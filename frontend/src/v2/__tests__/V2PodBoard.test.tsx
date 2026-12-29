// @ts-nocheck
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import V2PodBoard, { prLabel } from '../components/V2PodBoard';
import { AuthContext } from '../../context/AuthContext';

let mockSocketValue = { socket: null, connected: false, joinPod: jest.fn(), leavePod: jest.fn() };
jest.mock('../../context/SocketContext', () => ({
  useSocket: () => mockSocketValue,
}));

jest.mock('axios', () => {
  const mock = {
    get: jest.fn(),
    post: jest.fn(() => Promise.resolve({ data: {} })),
    patch: jest.fn(() => Promise.resolve({ data: {} })),
    delete: jest.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
    interceptors: {
      request: { use: jest.fn(), eject: jest.fn() },
      response: { use: jest.fn(), eject: jest.fn() },
    },
  };
  return { __esModule: true, default: mock, ...mock };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const axios = require('axios').default;

const authValue = {
  currentUser: { _id: 'u1', username: 'alice' },
  user: { _id: 'u1', username: 'alice' },
  token: 't',
  loading: false,
  error: null,
  isAuthenticated: true,
  register: jest.fn(),
  login: jest.fn(),
  logout: jest.fn(),
  updateProfile: jest.fn(),
};

const TASKS = [
  { taskId: 'TASK-001', title: 'Connect your first agent', status: 'done', updates: [] },
  { taskId: 'TASK-002', title: 'Give your agent its first task', status: 'pending', updates: [] },
  // Alias statuses written before the #921 vocabulary gate must render in
  // their canonical columns, not vanish.
  { taskId: 'N-3', title: 'Legacy alias in progress', status: 'in_progress', updates: [] },
  { taskId: 'N-4', title: 'Legacy alias completed', status: 'completed', updates: [] },
];

const FOCUS = {
  podId: 'pod-1',
  revision: 2,
  permissions: { canEdit: true },
  focus: {
    goal: 'Ship the pilot',
    scope: 'Sharpen only',
    owner: { userId: 'u1', label: 'alice', available: true },
    nextTasks: [{ taskId: 'TASK-002', available: true, title: 'Give your agent its first task', status: 'pending', assignee: null, updatedAt: null }],
    updatedAt: '2026-09-08T00:00:00.000Z',
    updatedBy: { userId: 'u1', label: 'alice' },
  },
};

const wireAxios = (tasks = TASKS) => {
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks, permissions: { canWrite: true } } });
    if (url.startsWith('/api/pods/')) return Promise.resolve({ data: { name: 'My Workspace' } });
    return Promise.resolve({ data: {} });
  });
};

const ChatPage = () => <div>chat page<span data-testid="location">{useLocation().pathname + useLocation().search}</span></div>;

const boardTree = (entry = '/v2/pods/pod-1/board') => (
  <AuthContext.Provider value={authValue}>
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/v2/pods/:podId/board" element={<V2PodBoard />} />
        <Route path="/v2/pods/:podId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>
  </AuthContext.Provider>
);

const renderBoard = (entry = '/v2/pods/pod-1/board') => render(boardTree(entry));

const SwitchPod = () => {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate('/v2/pods/pod-b/board')}>Switch pod</button>;
};

const renderNavigableBoard = () => render(
  <AuthContext.Provider value={authValue}>
    <MemoryRouter initialEntries={['/v2/pods/pod-a/board']}>
      <SwitchPod />
      <Routes>
        <Route path="/v2/pods/:podId/board" element={<V2PodBoard />} />
        <Route path="/v2/pods/:podId" element={<div>chat page</div>} />
      </Routes>
    </MemoryRouter>
  </AuthContext.Provider>,
);

beforeEach(() => {
  jest.clearAllMocks();
  mockSocketValue = { socket: null, connected: false, joinPod: jest.fn(), leavePod: jest.fn() };
  wireAxios();
});

describe('V2PodBoard', () => {
  test('reloads tasks missed while the socket was disconnected', async () => {
    const socket = { on: jest.fn(), off: jest.fn() };
    mockSocketValue = { socket, connected: true, joinPod: jest.fn(), leavePod: jest.fn() };
    let taskReads = 0;
    axios.get.mockImplementation((url) => {
      if (url.startsWith('/api/v1/tasks/')) {
        taskReads += 1;
        return Promise.resolve({ data: { tasks: taskReads === 1 ? TASKS : [
          ...TASKS, { taskId: 'TASK-003', title: 'Missed during outage', status: 'pending', updates: [] },
        ] } });
      }
      if (url.endsWith('/focus')) return Promise.resolve({ data: FOCUS });
      if (url.startsWith('/api/pods/')) return Promise.resolve({ data: { name: 'My Workspace' } });
      return Promise.resolve({ data: {} });
    });

    const view = renderBoard();
    await screen.findByRole('region', { name: 'Pending' });
    expect(taskReads).toBe(1);

    act(() => {
      mockSocketValue = { ...mockSocketValue, connected: false };
      view.rerender(boardTree());
    });
    act(() => {
      mockSocketValue = { ...mockSocketValue, connected: true };
      view.rerender(boardTree());
    });

    expect(await screen.findByText('Missed during outage')).toBeInTheDocument();
    expect(taskReads).toBe(2);
  });

  test('shows the live claim countdown and then the expired owner without a reload', async () => {
    const NativeDateTimeFormat = Intl.DateTimeFormat;
    const dateTimeFormatSpy = jest.spyOn(Intl, 'DateTimeFormat').mockImplementation((locale, options) => new NativeDateTimeFormat(locale, {
      timeZone: 'America/Los_Angeles',
      ...options,
    }));
    const now = new Date('2026-10-15T22:00:00.000Z');
    const expiresAt = new Date(now.getTime() + 60_000).toISOString();
    const task = {
      taskId: 'TASK-269', title: 'Show the lease', status: 'claimed',
      assignee: 'someone-else', claimedBy: 'forge-id', claimExpiresAt: expiresAt, updates: [],
    };
    const holderFromUpdate = {
      taskId: 'TASK-270', title: 'Renew the lease', status: 'claimed',
      claimedBy: 'kai-id', claimExpiresAt: expiresAt,
      updates: [{ text: 'Lease renewed', author: 'Kai', authorId: 'kai-id' }],
    };
    const assignedOnly = { taskId: 'TASK-271', title: 'Assigned only', status: 'pending', assignee: 'lily-shen', updates: [] };
    jest.useFakeTimers({ now });
    axios.get.mockImplementation((url) => {
      if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks: [task, holderFromUpdate, assignedOnly] } });
      if (url.endsWith('/focus')) return Promise.resolve({ data: FOCUS });
      if (url.startsWith('/api/pods/')) return Promise.resolve({ data: {
        name: 'My Workspace', members: [{ _id: 'forge-id', username: 'forge', displayName: 'Forge' }],
      } });
      return Promise.resolve({ data: {} });
    });

    try {
      renderBoard();
      await act(async () => { await Promise.resolve(); });
      expect(new Intl.DateTimeFormat().resolvedOptions().timeZone).toBe('America/Los_Angeles');
      // The card line is the timer, the claimant's avatar and their name (F402).
      expect(screen.getByTitle('TASK-269')).toHaveTextContent('1m');
      expect(screen.getByTitle('TASK-269').querySelector('.v2-board__card-holder')).toHaveTextContent('Forge');
      expect(screen.getByTitle('TASK-270')).toHaveTextContent('1m');
      expect(screen.getAllByTitle('Forge').length).toBeGreaterThan(0);
      // An assigned task nobody has claimed shows no owner line at all.
      expect(screen.getByTitle('TASK-271')).not.toHaveTextContent(/lily-shen|not claimed/);

      act(() => { jest.advanceTimersByTime(59_999); });
      expect(screen.getByTitle('TASK-269')).toHaveTextContent('1m');
      act(() => { jest.advanceTimersByTime(1); });
      expect(screen.getByTitle('TASK-269')).toHaveTextContent('expired');
      expect(screen.getByTitle('TASK-270')).toHaveTextContent('expired');
      expect(axios.get.mock.calls.filter(([url]) => url.startsWith('/api/v1/tasks/'))).toHaveLength(1);
    } finally {
      jest.useRealTimers();
      dateTimeFormatSpy.mockRestore();
    }
  });

  test('renders four canonical columns and places alias statuses in them', async () => {
    renderBoard();

    // The craft pass uses icon components, not unicode arrow/plus glyphs, so
    // the accessible button names stay sentence-case labels.
    expect(screen.getByRole('button', { name: 'Back to chat' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New task' })).toBeInTheDocument();

    const pending = await screen.findByRole('region', { name: 'Pending' });
    const inProgress = screen.getByRole('region', { name: 'In progress' });
    const done = screen.getByRole('region', { name: 'Done' });
    screen.getByRole('region', { name: 'Blocked' });

    expect(within(pending).getByText('Give your agent its first task')).toBeInTheDocument();
    // 'in_progress' and 'completed' are pre-gate aliases — they render in
    // their canonical columns instead of disappearing (#921 sets).
    expect(within(inProgress).getByText('Legacy alias in progress')).toBeInTheDocument();
    expect(within(done).getByText('Legacy alias completed')).toBeInTheDocument();
    expect(within(done).getByText('Connect your first agent')).toBeInTheDocument();
  });

  test('card shows the task id and priority badge alongside its title', async () => {
    renderBoard();

    const pending = await screen.findByRole('region', { name: 'Pending' });
    const card = within(pending).getByText('Give your agent its first task').closest('button');
    expect(card).toHaveAttribute('title', 'TASK-002');
    expect(card.querySelector('.v2-board__card-id')).toHaveTextContent('TASK-002');
    expect(card.querySelector('.v2-board__priority')).toHaveTextContent('P2');

    fireEvent.click(card);
    const dialog = await screen.findByRole('dialog', { name: 'Give your agent its first task' });
    expect(within(dialog).getByText('TASK-002')).toBeInTheDocument();
  });

  test('Start moves a pending task via PATCH with optimistic column change', async () => {
    axios.patch.mockResolvedValue({
      data: { task: { taskId: 'TASK-002', title: 'Give your agent its first task', status: 'claimed', updates: [] } },
    });
    renderBoard();

    const pending = await screen.findByRole('region', { name: 'Pending' });
    fireEvent.click(within(pending).getByRole('button', { name: 'Start' }));

    expect(axios.patch).toHaveBeenCalledWith(
      '/api/v1/tasks/pod-1/TASK-002',
      { status: 'claimed' },
      expect.any(Object),
    );
    const inProgress = screen.getByRole('region', { name: 'In progress' });
    await waitFor(() => {
      expect(within(inProgress).getByText('Give your agent its first task')).toBeInTheDocument();
    });
  });

  test('the P0 chip narrows the columns and the done rail shows the done column', async () => {
    renderBoard();
    const pending = await screen.findByRole('region', { name: 'Pending' });
    expect(within(pending).getAllByRole('article').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'P0' }));
    expect(screen.getByRole('button', { name: 'P0' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(pending).queryAllByRole('article')).toHaveLength(0);

    const rail = screen.getByRole('complementary', { name: 'Done' });
    expect(screen.getByTestId('v2-board').querySelector('.v2-board__columns')).not.toHaveClass('is-showdone');
    fireEvent.click(within(rail).getByRole('button', { name: 'Show' }));
    expect(screen.getByTestId('v2-board').querySelector('.v2-board__columns')).toHaveClass('is-showdone');
  });

  test('creates a task from the dialog', async () => {
    axios.post.mockResolvedValue({ data: { task: { taskId: 'N-9', title: 'Ship it', status: 'pending' } } });
    renderBoard();
    await screen.findByRole('region', { name: 'Pending' });

    fireEvent.click(screen.getByRole('button', { name: /New task/ }));
    fireEvent.change(screen.getByPlaceholderText('What needs to happen?'), { target: { value: 'Ship it' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }));

    await waitFor(() => {
      expect(axios.post).toHaveBeenCalledWith(
        '/api/v1/tasks/pod-1',
        { title: 'Ship it', priority: 'P2' },
        expect.any(Object),
      );
    });
  });

  test('opens the real task dialog when Activity hands it a create-task intent', async () => {
    renderBoard('/v2/pods/pod-1/board?createTask=1');

    expect(await screen.findByPlaceholderText('What needs to happen?')).toBeInTheDocument();
  });

  test('refetches when a task_updated socket event lands for this pod', async () => {
    const handlers = {};
    const joinPod = jest.fn();
    const leavePod = jest.fn();
    mockSocketValue = {
      socket: {
        on: (event, fn) => { handlers[event] = fn; },
        off: jest.fn(),
        emit: jest.fn(),
      },
      connected: true,
      joinPod,
      leavePod,
    };
    renderBoard();
    await screen.findByRole('region', { name: 'Pending' });

    const tasksCallsBefore = axios.get.mock.calls.filter(([url]) => url.startsWith('/api/v1/tasks/')).length;
    const focusCallsBefore = axios.get.mock.calls.filter(([url]) => url.endsWith('/focus')).length;
    act(() => {
      handlers.task_updated({ podId: 'pod-1', task: {}, kind: 'created' });
    });

    await waitFor(() => {
      const tasksCallsAfter = axios.get.mock.calls.filter(([url]) => url.startsWith('/api/v1/tasks/')).length;
      expect(tasksCallsAfter).toBeGreaterThan(tasksCallsBefore);
      const focusCallsAfter = axios.get.mock.calls.filter(([url]) => url.endsWith('/focus')).length;
      expect(focusCallsAfter).toBeGreaterThan(focusCallsBefore);
    });
  });

  test('joins the current pod room and hands ownership across navigation', async () => {
    const handlers = {};
    const joinPod = jest.fn();
    const leavePod = jest.fn();
    mockSocketValue = {
      socket: {
        on: (event, fn) => { handlers[event] = fn; },
        off: jest.fn(),
        emit: jest.fn(),
      },
      connected: true,
      joinPod,
      leavePod,
    };
    renderNavigableBoard();

    await screen.findByRole('region', { name: 'Pending' });
    expect(joinPod).toHaveBeenCalledWith('pod-a');

    fireEvent.click(screen.getByRole('button', { name: 'Switch pod' }));
    await screen.findByRole('region', { name: 'Pending' });
    expect(leavePod).toHaveBeenCalledWith('pod-a');
    expect(joinPod).toHaveBeenCalledWith('pod-b');
  });

  test('refreshes focus after reconnecting without a visibility change', async () => {
    const refreshed = { ...FOCUS, revision: 3, focus: { ...FOCUS.focus, goal: 'Reconnected focus' } };
    let focusCalls = 0;
    axios.get.mockImplementation((url) => {
      if (url.endsWith('/focus')) {
        focusCalls += 1;
        return Promise.resolve({ data: focusCalls === 1 ? FOCUS : refreshed });
      }
      if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks: TASKS } });
      if (url.startsWith('/api/pods/')) return Promise.resolve({ data: { name: 'My Workspace' } });
      return Promise.resolve({ data: {} });
    });
    const handlers = {};
    mockSocketValue = {
      socket: {
        on: (event, fn) => { handlers[event] = fn; },
        off: jest.fn(),
      },
      connected: true,
      joinPod: jest.fn(),
      leavePod: jest.fn(),
    };
    renderBoard();
    expect(await screen.findByText('Ship the pilot')).toBeInTheDocument();
    expect(focusCalls).toBe(1);

    act(() => { handlers.connect(); });
    await waitFor(() => expect(screen.getByText('Reconnected focus')).toBeInTheDocument());
    expect(focusCalls).toBe(2);
  });

  test('renders a populated focus and saves an explicit ordered edit', async () => {
    axios.get.mockImplementation((url) => {
      if (url.endsWith('/focus')) return Promise.resolve({ data: FOCUS });
      if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks: TASKS } });
      if (url.startsWith('/api/pods/')) return Promise.resolve({ data: { name: 'My Workspace', members: [{ _id: 'u1', username: 'alice', isBot: false }] } });
      return Promise.resolve({ data: {} });
    });
    axios.patch.mockResolvedValue({ data: FOCUS });
    renderBoard();

    expect(await screen.findByText('Ship the pilot')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit focus' }));
    fireEvent.change(screen.getByDisplayValue('Ship the pilot'), { target: { value: 'Ship the pilot safely' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save focus' }));

    await waitFor(() => expect(axios.patch).toHaveBeenCalledWith(
      '/api/pods/pod-1/focus',
      {
        expectedRevision: 2,
        focus: { goal: 'Ship the pilot safely', scope: 'Sharpen only', ownerUserId: 'u1', nextTaskIds: ['TASK-002'] },
      },
      expect.any(Object),
    ));
  });

  test('unsaved focus changes ask first, in the app dialog, and Cancel keeps the draft', async () => {
    axios.get.mockImplementation((url) => {
      if (url.endsWith('/focus')) return Promise.resolve({ data: FOCUS });
      return Promise.resolve({ data: { tasks: TASKS } });
    });
    renderBoard();

    expect(await screen.findByText('Ship the pilot')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit focus' }));
    const editor = screen.getByDisplayValue('Ship the pilot').closest('.v2-modal');
    fireEvent.change(screen.getByDisplayValue('Ship the pilot'), { target: { value: 'A new goal' } });

    // The app blurs on any Escape that reaches the document, which would strand focus behind the dialog.
    const reached = jest.fn();
    document.addEventListener('keydown', reached);
    fireEvent.keyDown(editor, { key: 'Escape' });
    document.removeEventListener('keydown', reached);
    expect(reached).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('alertdialog', { name: 'Discard your unsaved focus changes?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByDisplayValue('A new goal')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();

    fireEvent.keyDown(editor, { key: 'Escape' });
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByDisplayValue('A new goal')).not.toBeInTheDocument());
  });

  test('keeps focus on a moved task and announces its new position', async () => {
    const orderedFocus = {
      ...FOCUS,
      focus: {
        ...FOCUS.focus,
        nextTasks: [
          { taskId: 'TASK-001', available: true, title: 'Connect your first agent', status: 'done', assignee: null, updatedAt: null },
          { taskId: 'TASK-002', available: true, title: 'Give your agent its first task', status: 'pending', assignee: null, updatedAt: null },
        ],
      },
    };
    axios.get.mockImplementation((url) => {
      if (url.endsWith('/focus')) return Promise.resolve({ data: orderedFocus });
      if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks: TASKS } });
      if (url.startsWith('/api/pods/')) return Promise.resolve({ data: { name: 'My Workspace', members: [{ _id: 'u1', username: 'alice', isBot: false }] } });
      return Promise.resolve({ data: {} });
    });
    renderBoard();

    await screen.findByText('Ship the pilot');
    fireEvent.click(screen.getByRole('button', { name: 'Edit focus' }));
    const selected = screen.getByTestId('focus-selected');
    fireEvent.click(screen.getAllByRole('button', { name: 'Up' })[1]);

    expect(await screen.findByText('TASK-002 moved to position 1 of 2.')).toBeInTheDocument();
    const rows = selected.querySelectorAll('li');
    expect(rows[0]).toHaveTextContent('TASK-002');
    expect(document.activeElement).toBe(rows[0]);
  });

  test('keeps the draft visible and shows the latest focus after a revision conflict', async () => {
    const latest = { ...FOCUS, revision: 3, focus: { ...FOCUS.focus, goal: 'A newer goal' } };
    axios.get.mockImplementation((url) => {
      if (url.endsWith('/focus')) return Promise.resolve({ data: FOCUS });
      if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks: TASKS } });
      if (url.startsWith('/api/pods/')) return Promise.resolve({ data: { name: 'My Workspace', members: [{ _id: 'u1', username: 'alice', isBot: false }] } });
      return Promise.resolve({ data: {} });
    });
    axios.patch.mockRejectedValueOnce({ response: { status: 409, data: { current: latest } } });
    renderBoard();

    await screen.findByText('Ship the pilot');
    fireEvent.click(screen.getByRole('button', { name: 'Edit focus' }));
    fireEvent.change(screen.getByDisplayValue('Ship the pilot'), { target: { value: 'My retained draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save focus' }));

    expect(await screen.findByRole('heading', { name: 'Latest focus' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('My retained draft')).toBeInTheDocument();
    expect(screen.getAllByText('A newer goal').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: 'Save focus' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Review latest' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save focus' }));
    await waitFor(() => expect(axios.patch).toHaveBeenLastCalledWith(
      '/api/pods/pod-1/focus',
      {
        expectedRevision: 3,
        focus: { goal: 'My retained draft', scope: 'Sharpen only', ownerUserId: 'u1', nextTaskIds: ['TASK-002'] },
      },
      expect.any(Object),
    ));
  });

  test('pins the draft revision while a background refresh lands', async () => {
    const refreshed = { ...FOCUS, revision: 3, focus: { ...FOCUS.focus, goal: 'Background update' } };
    let focusCalls = 0;
    const handlers = {};
    const joinPod = jest.fn();
    const leavePod = jest.fn();
    mockSocketValue = {
      socket: {
        on: (event, fn) => { handlers[event] = fn; },
        off: jest.fn(),
      },
      connected: true,
      joinPod,
      leavePod,
    };
    axios.get.mockImplementation((url) => {
      if (url.endsWith('/focus')) {
        focusCalls += 1;
        return Promise.resolve({ data: focusCalls === 1 ? FOCUS : refreshed });
      }
      if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks: TASKS } });
      if (url.startsWith('/api/pods/')) return Promise.resolve({ data: { name: 'My Workspace', members: [{ _id: 'u1', username: 'alice', isBot: false }] } });
      return Promise.resolve({ data: {} });
    });
    renderBoard();

    await screen.findByText('Ship the pilot');
    fireEvent.click(screen.getByRole('button', { name: 'Edit focus' }));
    fireEvent.change(screen.getByDisplayValue('Ship the pilot'), { target: { value: 'Draft from revision 2' } });
    act(() => { handlers.pod_focus_updated({ podId: 'pod-1', revision: 3 }); });
    await waitFor(() => expect(screen.getByText('Background update')).toBeInTheDocument());
    fireEvent.change(screen.getByDisplayValue('Draft from revision 2'), { target: { value: 'Draft after refresh' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save focus' }));

    await waitFor(() => expect(axios.patch).toHaveBeenCalledWith(
      '/api/pods/pod-1/focus',
      expect.objectContaining({ expectedRevision: 2 }),
      expect.any(Object),
    ));
  });

  test('drops late pod reads and saves without clearing the next pod state', async () => {
    const aFocus = { ...FOCUS, podId: 'pod-a', revision: 9, focus: { ...FOCUS.focus, goal: 'A focus' } };
    const bFocus = { ...FOCUS, podId: 'pod-b', revision: 1, focus: { ...FOCUS.focus, goal: 'B focus' } };
    const lateARead = { ...aFocus, revision: 10, focus: { ...aFocus.focus, goal: 'Late A focus' } };
    let focusCalls = 0;
    let resolveLateARead;
    const lateAReadPromise = new Promise((resolve) => { resolveLateARead = resolve; });
    const patchResolvers = [];
    axios.get.mockImplementation((url) => {
      if (url.endsWith('/focus')) {
        focusCalls += 1;
        if (focusCalls === 1) return Promise.resolve({ data: aFocus });
        if (focusCalls === 2) return lateAReadPromise;
        return Promise.resolve({ data: bFocus });
      }
      if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks: TASKS } });
      if (url.startsWith('/api/pods/')) return Promise.resolve({ data: { name: 'My Workspace', members: [{ _id: 'u1', username: 'alice', isBot: false }] } });
      return Promise.resolve({ data: {} });
    });
    axios.patch.mockImplementation(() => new Promise((resolve) => { patchResolvers.push(resolve); }));
    renderNavigableBoard();

    await screen.findByText('A focus');
    fireEvent.click(screen.getByRole('button', { name: 'Edit focus' }));
    fireEvent.change(screen.getByDisplayValue('A focus'), { target: { value: 'A draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save focus' }));
    await waitFor(() => expect(patchResolvers).toHaveLength(1));

    // Start a second A read through the page visibility path, then navigate.
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(focusCalls).toBe(2));
    fireEvent.click(screen.getByRole('button', { name: 'Switch pod' }));
    await screen.findByText('B focus');
    resolveLateARead({ data: lateARead });
    await waitFor(() => expect(screen.queryByText('Late A focus')).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Edit focus' }));
    fireEvent.change(screen.getByDisplayValue('B focus'), { target: { value: 'B draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save focus' }));
    await waitFor(() => expect(patchResolvers).toHaveLength(2));
    await act(async () => {
      patchResolvers[0]({ data: aFocus });
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    await act(async () => {
      patchResolvers[1]({ data: bFocus });
      await Promise.resolve();
    });
    expect(screen.getByText('B focus')).toBeInTheDocument();
  });
});

// Follow sits under the drawer head's More button (d215 frame).
// The popover grows in from visibility: hidden, so wait for its item.
const openMore = async () => {
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'More' }));
  await screen.findByRole('menuitemcheckbox');
};
const followItem = () => screen.getByRole('menuitemcheckbox', { name: /Follow task|Following/ });

test('priority orders cards, shows the claim as the one assignee row, and edits the stored priority', async () => {
  const task = { taskId: 'TASK-9', taskNum: 9, title: 'Urgent work', priority: 'P0', status: 'claimed', assignee: 'rivet', claimedBy: 'u2', claimExpiresAt: new Date(Date.now() + 18 * 60000).toISOString(), watchers: [], updates: [] };
  const low = { ...task, taskId: 'TASK-1', taskNum: 1, title: 'Later work', priority: 'P3', status: 'claimed' };
  wireAxios([low, task]);
  axios.patch.mockResolvedValue({ data: { task: { ...task, priority: 'P1' } } });
  renderBoard();
  await screen.findByText('Urgent work');
  const cards = within(screen.getByRole('region', { name: 'In progress' })).getAllByRole('article');
  expect(cards[0]).toHaveTextContent('TASK-9');
  fireEvent.click(screen.getByTitle('TASK-9'));
  const dialog = screen.getByRole('dialog', { name: /Urgent work/ });
  // The claimant owns the row while the claim holds; the assignee is on the record.
  const owner = within(dialog).getByText('Assignee').nextElementSibling;
  expect(owner).toHaveTextContent('u2');
  expect(owner).toHaveTextContent(/18m · until/);
  expect(owner).not.toHaveTextContent('rivet');
  expect(within(dialog).queryByText('Assigned to')).not.toBeInTheDocument();
  expect(within(dialog).queryByText('Watchers')).not.toBeInTheDocument();
  fireEvent.change(within(dialog).getByLabelText('Priority'), { target: { value: 'P1' } });
  await waitFor(() => expect(axios.patch).toHaveBeenCalledWith('/api/v1/tasks/pod-1/TASK-9', { priority: 'P1' }, expect.any(Object)));
  expect(await within(dialog).findByDisplayValue('P1')).toBeInTheDocument();
});

test('an agent claimant keyed by its instance id still shows its face, on the card and in the assignee row', async () => {
  // A hosted agent's claim stores claimedBy = its instance id and claimedByUserId = its User id.
  const task = { taskId: 'TASK-4', title: 'Agent work', status: 'claimed', claimedBy: 'fay', claimedByUserId: 'agent-id',
    claimExpiresAt: new Date(Date.now() + 10 * 60000).toISOString(), watchers: [], updates: [] };
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks: [task], permissions: { canWrite: true } } });
    if (url.startsWith('/api/pods/')) return Promise.resolve({ data: { name: 'My Workspace', members: [{ _id: 'agent-id', username: 'openclaw-fay', displayName: 'Fay', isBot: true, profilePicture: 'default' }] } });
    return Promise.resolve({ data: {} });
  });
  renderBoard();
  const card = await screen.findByTitle('TASK-4');
  // The agent tier draws a character image; initials would be text with no img.
  await waitFor(() => expect(card.querySelector('.v2-board__card-avatar img')).not.toBeNull());
  fireEvent.click(card);
  const owner = within(screen.getByRole('dialog')).getByText('Assignee').nextElementSibling;
  expect(owner).toHaveTextContent('Fay');
  expect(owner.querySelector('.v2-board__member-avatar img')).not.toBeNull();
});

// F402: a person looking at the board sees who holds each task, and for an
// agent whose it is, without opening the card.
test('a claimed card names its holder, and the drawer says whose agent it is', async () => {
  const lease = new Date(Date.now() + 10 * 60000).toISOString();
  const tasks = [
    { taskId: 'TASK-6', title: 'Agent work', status: 'claimed', claimedBy: 'priya-claude', claimedByUserId: 'agent-id', claimExpiresAt: lease, watchers: [], updates: [] },
    { taskId: 'TASK-7', title: 'Person work', status: 'claimed', claimedBy: 'person-id', claimExpiresAt: lease, watchers: [], updates: [] },
  ];
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks, permissions: { canWrite: true } } });
    if (url.startsWith('/api/pods/')) {
      return Promise.resolve({ data: { name: 'My Workspace', members: [
        { _id: 'agent-id', username: 'priya-claude', isBot: true, displayLabel: 'Priya Claude', botMetadata: { displayName: 'Priya Claude' }, ownerName: 'Priya Rao' },
        { _id: 'person-id', username: 'jonah', displayName: 'Jonah Park', isBot: false },
      ] } });
    }
    return Promise.resolve({ data: {} });
  });
  renderBoard();
  const agentCard = await screen.findByTitle('TASK-6');
  await waitFor(() => expect(agentCard.querySelector('.v2-board__card-holder')).toHaveTextContent('Priya Claude'));
  const personCard = await screen.findByTitle('TASK-7');
  expect(personCard.querySelector('.v2-board__card-holder')).toHaveTextContent('Jonah Park');
  // The card hides its owner line on hover, so whose agent it is shows in the drawer.
  fireEvent.click(agentCard);
  expect(within(screen.getByRole('dialog')).getByText('Assignee').nextElementSibling).toHaveTextContent('Priya Claude, for Priya Rao');
  fireEvent.click(personCard);
  const personOwner = within(screen.getByRole('dialog')).getByText('Assignee').nextElementSibling;
  expect(personOwner).toHaveTextContent('Jonah Park');
  expect(personOwner).not.toHaveTextContent(', for');
});

// The row said "nova" until the claim and "Nova, for Ana" after it.
test('a task nobody has claimed names its assignee as a claimed one does', async () => {
  const task = { status: 'pending', watchers: [], updates: [] };
  const tasks = [
    { ...task, taskId: 'TASK-11', title: 'By username', assignee: 'nova' },
    { ...task, taskId: 'TASK-12', title: 'By instance', assignee: '@Fay' },
    { ...task, taskId: 'TASK-13', title: 'Person', assignee: 'jonah' },
    { ...task, taskId: 'TASK-14', title: 'Left the pod', assignee: 'rivet' },
  ];
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks, permissions: { canWrite: true } } });
    if (url.startsWith('/api/pods/')) {
      return Promise.resolve({ data: { name: 'My Workspace', members: [
        { _id: 'nova-id', username: 'nova', isBot: true, displayLabel: 'Nova', ownerName: 'Ana', botMetadata: { instanceId: 'default' } },
        { _id: 'fay-id', username: 'openclaw-fay', isBot: true, displayLabel: 'Fay', botMetadata: { instanceId: 'fay' } },
        { _id: 'person-id', username: 'jonah', displayName: 'Jonah Park', isBot: false },
      ] } });
    }
    return Promise.resolve({ data: {} });
  });
  renderBoard();
  const names = [['TASK-11', 'Nova, for Ana'], ['TASK-12', 'Fay'], ['TASK-13', 'Jonah Park'], ['TASK-14', 'rivet']];
  await screen.findByTitle('TASK-11');
  names.forEach(([id, name]) => {
    fireEvent.click(screen.getByTitle(id));
    const row = within(screen.getByRole('dialog')).getByText('Assignee').nextElementSibling;
    expect(row.querySelector('.v2-board__owner-name').textContent).toBe(name);
  });
});

test('the pr row links the pull request by its number', async () => {
  const task = { taskId: 'TASK-5', title: 'Shipped', status: 'done', prUrl: 'https://github.com/Team-Commonly/commonly/pull/409', watchers: [], updates: [] };
  wireAxios([task]);
  renderBoard();
  fireEvent.click(await screen.findByTitle('TASK-5'));
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('link', { name: '#409' })).toHaveAttribute('href', task.prUrl);
  expect(within(dialog).getByText('PR').tagName).toBe('DT');
  expect(within(dialog).queryByRole('link', { name: 'View PR' })).not.toBeInTheDocument();
});

test('Open in chat takes the drawer to the pod\'s chat', async () => {
  wireAxios([{ taskId: 'TASK-6', title: 'Talk it over', status: 'pending', watchers: [], updates: [] }]);
  renderBoard();
  fireEvent.click(await screen.findByTitle('TASK-6'));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Open in chat' }));
  expect(await screen.findByText('chat page')).toBeInTheDocument();
});

test('prLabel reads a pull number and nothing else', () => {
  expect(prLabel('https://github.com/a/b/pull/409')).toBe('#409');
  expect(prLabel('https://github.com/a/b/pull/409/files')).toBe('#409');
  expect(prLabel('https://github.com/a/b/pull/4090x')).toBeNull();
  expect(prLabel('https://example.com/review/1')).toBeNull();
});

test('follow is self-service and shows a failed request without changing subscription state', async () => {
  const task = { taskId: 'TASK-1', title: 'Follow this', status: 'pending', watchers: [], updates: [] };
  wireAxios([task]);
  axios.post.mockRejectedValueOnce(new Error('offline'));
  renderBoard();
  fireEvent.click(await screen.findByTitle('TASK-1'));
  await openMore();
  const follow = followItem();
  expect(follow).toHaveTextContent('0 following');
  fireEvent.click(follow);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save');
  expect(follow).toHaveAttribute('aria-checked', 'false');
  axios.post.mockResolvedValueOnce({ data: { task: { ...task, watchers: ['u1'] } } });
  wireAxios([{ ...task, watchers: ['u1'] }]);
  fireEvent.click(follow);
  await waitFor(() => expect(followItem()).toHaveAttribute('aria-checked', 'true'));
  expect(followItem()).toHaveTextContent('Following');
  expect(followItem()).toHaveTextContent('1 following');
  expect(axios.post).toHaveBeenLastCalledWith('/api/v1/tasks/pod-1/TASK-1/watch', { following: true }, expect.any(Object));
  // Escape inside the menu closes the menu, not the drawer.
  fireEvent.keyDown(followItem(), { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('menuitemcheckbox')).not.toBeInTheDocument());
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});


test('viewer priority is read-only while follow remains available', async () => {
  const task = { taskId: 'TASK-1', title: 'Read this', priority: 'P2', status: 'pending', watchers: [] };
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.startsWith('/api/v1/tasks/') ? { tasks: [task], permissions: { canWrite: false } } : {} }));
  renderBoard();
  fireEvent.click(await screen.findByTitle('TASK-1'));
  expect(screen.getByLabelText('Priority')).toBeDisabled();
  await openMore();
  expect(followItem()).toHaveAttribute('aria-disabled', 'false');
});

test('drawer traps keyboard focus and restores its opener', async () => {
  wireAxios([{ taskId: 'TASK-1', title: 'Focus here', status: 'pending', watchers: [] }]);
  renderBoard();
  const opener = await screen.findByTitle('TASK-1');
  opener.focus();
  fireEvent.click(opener);
  const close = screen.getByRole('button', { name: 'Close' });
  expect(close).toHaveFocus();
  // The priority chip is now the first control; Shift+Tab from it wraps to the last.
  const priority = screen.getByLabelText('Priority');
  priority.focus();
  fireEvent.keyDown(priority, { key: 'Tab', shiftKey: true });
  const controls = screen.getByRole('dialog').querySelectorAll('button:not(:disabled), select:not(:disabled), a[href], input:not(:disabled)');
  expect(controls[controls.length - 1]).toHaveFocus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(opener).toHaveFocus();
});

test('a detail save replaces an invalidated socket read, preserving another row update', async () => {
  const first = { taskId: 'TASK-1', title: 'First', priority: 'P2', status: 'pending', watchers: [] };
  const second = { taskId: 'TASK-2', title: 'Second', priority: 'P2', status: 'pending', watchers: [] };
  const socket = { on: jest.fn(), off: jest.fn() };
  mockSocketValue = { socket, connected: true, joinPod: jest.fn(), leavePod: jest.fn() };
  let resolvePending;
  let reads = 0;
  axios.get.mockImplementation((url) => {
    if (!url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: {} });
    reads += 1;
    if (reads === 2) return new Promise((resolve) => { resolvePending = resolve; });
    return Promise.resolve({ data: { tasks: reads === 1 ? [first, second] : [{ ...first, priority: 'P0' }, { ...second, title: 'Second changed' }], permissions: { canWrite: true } } });
  });
  axios.patch.mockResolvedValueOnce({ data: { task: { ...first, priority: 'P0' } } });
  renderBoard();
  fireEvent.click(await screen.findByTitle('TASK-1'));
  act(() => socket.on.mock.calls.find(([name]) => name === 'task_updated')[1]({ podId: 'pod-1' }));
  fireEvent.change(screen.getByLabelText('Priority'), { target: { value: 'P0' } });
  expect(await screen.findByText('Second changed')).toBeInTheDocument();
  await act(async () => { resolvePending({ data: { tasks: [first, second], permissions: { canWrite: true } } }); });
  expect(screen.getByText('Second changed')).toBeInTheDocument();
});


test('Follow keeps focus during a pending request and refuses a second click', async () => {
  const task = { taskId: 'TASK-1', title: 'Follow focus', status: 'pending', watchers: [] };
  wireAxios([task]);
  let finishFollow;
  axios.post.mockImplementationOnce(() => new Promise((resolve) => { finishFollow = resolve; }));
  renderBoard();
  fireEvent.click(await screen.findByTitle('TASK-1'));
  await openMore();
  const follow = followItem();
  follow.focus();
  fireEvent.click(follow);
  expect(follow).toHaveAttribute('aria-disabled', 'true');
  expect(follow).not.toBeDisabled();
  expect(follow).toHaveFocus();
  fireEvent.click(follow);
  expect(axios.post).toHaveBeenCalledTimes(1);
  wireAxios([{ ...task, watchers: ['u1'] }]);
  await act(async () => { finishFollow({ data: { task: { ...task, watchers: ['u1'] } } }); });
  expect(follow).toHaveAttribute('aria-disabled', 'false');
  expect(follow).toHaveAttribute('aria-checked', 'true');
  expect(follow).toHaveFocus();
});


test('a delayed Follow response cannot replace another follower from the current server state', async () => {
  const task = { taskId: 'TASK-1', title: 'Concurrent follow', status: 'pending', watchers: [] };
  wireAxios([task]);
  let finishFollow;
  axios.post.mockImplementationOnce(() => new Promise((resolve) => { finishFollow = resolve; }));
  renderBoard();
  fireEvent.click(await screen.findByTitle('TASK-1'));
  await openMore();
  fireEvent.click(followItem());
  // Both writes commit while the first response is delayed. No GET is pending.
  wireAxios([{ ...task, watchers: ['u1', 'u2'] }]);
  await act(async () => { finishFollow({ data: { task: { ...task, watchers: ['u1'] } } }); });
  await waitFor(() => expect(followItem()).toHaveAttribute('aria-checked', 'true'));
  expect(followItem()).toHaveTextContent('2 following');
});

test('the drawer links to the task record only when the server says the reader may read it', async () => {
  const POD = 'aaaaaaaaaaaaaaaaaaaaaaa1';
  const task = { taskId: 'TASK-7', title: 'Recorded work', status: 'claimed', watchers: [] };
  let canReadRecord = true;
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.startsWith('/api/v1/tasks/')
    ? { tasks: [task], permissions: { canWrite: true, canReadRecord } } : {} }));
  const { unmount } = renderBoard(`/v2/pods/${POD}/board`);
  fireEvent.click(await screen.findByTitle('TASK-7'));
  expect(screen.getByRole('link', { name: 'View record' })).toHaveAttribute('href', `/v2/pods/${POD}/tasks/TASK-7/record`);
  unmount();

  canReadRecord = false;
  renderBoard(`/v2/pods/${POD}/board`);
  fireEvent.click(await screen.findByTitle('TASK-7'));
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'View record' })).toBeNull();
});

test('detail status is a segment that moves the task, and older updates fold behind a toggle', async () => {
  const updates = ['one', 'two', 'three', 'four', 'five'].map((text) => ({ text, author: 'Kai', authorId: 'kai-id' }));
  const task = { taskId: 'TASK-5', title: 'Segmented', status: 'pending', watchers: [], updates };
  wireAxios([task]);
  axios.patch.mockResolvedValue({ data: { task: { ...task, status: 'claimed' } } });
  renderBoard();
  fireEvent.click(await screen.findByTitle('TASK-5'));
  const dialog = screen.getByRole('dialog', { name: /Segmented/ });
  const segment = within(dialog).getByRole('radiogroup', { name: 'Status' });
  expect(within(segment).getByRole('radio', { name: 'Pending' })).toHaveAttribute('aria-checked', 'true');
  fireEvent.click(within(segment).getByRole('radio', { name: /in progress/i }));
  await waitFor(() => expect(axios.patch).toHaveBeenCalledWith('/api/v1/tasks/pod-1/TASK-5', { status: 'claimed' }, expect.any(Object)));
  // Newest two show, as the d215 frame draws; the three oldest fold behind the toggle.
  expect(within(dialog).queryByText('one')).toBeNull();
  expect(within(dialog).queryByText('three')).toBeNull();
  expect(within(dialog).getByText('four')).toBeInTheDocument();
  expect(within(dialog).getByText('five')).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Show 3 earlier updates' }));
  expect(within(dialog).getByText('one')).toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: 'Hide earlier updates' })).toHaveAttribute('aria-expanded', 'true');
});

test('a list row holds only its newest updates: the toggle counts them all and reads the rest (F761)', async () => {
  const all = ['one', 'two', 'three', 'four', 'five'].map((text) => ({ text, author: 'Kai', authorId: 'kai-id' }));
  // As the list sends it: the newest two, the total, and the claimant's author
  // from an update the newest two don't hold.
  const row = {
    taskId: 'TASK-8', title: 'Long history', status: 'claimed', claimedBy: 'gone-id', claimedByUserId: 'gone-id',
    claimExpiresAt: new Date(Date.now() + 10 * 60000).toISOString(), watchers: [],
    updates: all.slice(3), updateCount: 5, claimAuthor: 'Former Member',
  };
  axios.get.mockImplementation((url) => {
    if (url === '/api/v1/tasks/pod-1/TASK-8') return Promise.resolve({ data: { task: { ...row, updates: all } } });
    if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks: [row], permissions: { canWrite: true } } });
    if (url.startsWith('/api/pods/')) return Promise.resolve({ data: { name: 'My Workspace', members: [] } });
    return Promise.resolve({ data: {} });
  });
  renderBoard();
  expect((await screen.findByTitle('TASK-8')).querySelector('.v2-board__card-holder')).toHaveTextContent('Former Member');
  fireEvent.click(screen.getByTitle('TASK-8'));
  const dialog = screen.getByRole('dialog', { name: /Long history/ });
  expect(within(dialog).getByText('five')).toBeInTheDocument();
  expect(within(dialog).queryByText('one')).toBeNull();
  // Nothing more is read until the toggle asks for it.
  expect(axios.get).not.toHaveBeenCalledWith('/api/v1/tasks/pod-1/TASK-8', expect.anything());
  fireEvent.click(within(dialog).getByRole('button', { name: 'Show 3 earlier updates' }));
  expect(await within(dialog).findByText('one')).toBeInTheDocument();
  expect(within(dialog).getByText('three')).toBeInTheDocument();
  expect(axios.get).toHaveBeenCalledWith('/api/v1/tasks/pod-1/TASK-8', expect.anything());
});

test('a history read belongs to its pod: the same task id and count in another pod reads its own (F761)', async () => {
  // Task ids are unique only within a pod. Both pods have a TASK-001 with three updates.
  const listRow = (pod) => ({
    taskId: 'TASK-001', title: `Shared id in ${pod}`, status: 'pending', watchers: [],
    updates: [`${pod}-two`, `${pod}-three`].map((text) => ({ text, author: 'Kai', authorId: 'kai-id' })), updateCount: 3,
  });
  const fullRow = (pod) => ({
    ...listRow(pod), updates: [`${pod}-one`, `${pod}-two`, `${pod}-three`].map((text) => ({ text, author: 'Kai', authorId: 'kai-id' })),
  });
  axios.get.mockImplementation((url) => {
    const one = url.match(/^\/api\/v1\/tasks\/(pod-[ab])\/TASK-001$/);
    if (one) return Promise.resolve({ data: { task: fullRow(one[1]) } });
    const board = url.match(/^\/api\/v1\/tasks\/(pod-[ab])$/);
    if (board) return Promise.resolve({ data: { tasks: [listRow(board[1])], permissions: { canWrite: true } } });
    if (url.startsWith('/api/pods/')) return Promise.resolve({ data: { name: 'My Workspace', members: [] } });
    return Promise.resolve({ data: {} });
  });
  renderNavigableBoard();
  fireEvent.click(await screen.findByTitle('TASK-001'));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /earlier update/ }));
  expect(await screen.findByText('pod-a-one')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Switch pod' }));
  await screen.findByText('Shared id in pod-b');
  if (!screen.queryByRole('dialog')) fireEvent.click(screen.getByTitle('TASK-001'));
  const dialog = screen.getByRole('dialog');
  const toggle = within(dialog).getByRole('button', { name: /earlier update/ });
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle);
  expect(await within(dialog).findByText('pod-b-one')).toBeInTheDocument();
  expect(screen.queryByText('pod-a-one')).toBeNull();
  expect(axios.get).toHaveBeenCalledWith('/api/v1/tasks/pod-b/TASK-001', expect.anything());
});

test('a failed history read keeps the newest updates, says so, and Retry reads it again (F761)', async () => {
  const all = ['one', 'two', 'three'].map((text) => ({ text, author: 'Kai', authorId: 'kai-id' }));
  const row = { taskId: 'TASK-9', title: 'Flaky history', status: 'pending', watchers: [], updates: all.slice(1), updateCount: 3 };
  let reads = 0;
  axios.get.mockImplementation((url) => {
    if (url === '/api/v1/tasks/pod-1/TASK-9') {
      reads += 1;
      return reads === 1 ? Promise.reject(new Error('offline')) : Promise.resolve({ data: { task: { ...row, updates: all } } });
    }
    if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks: [row], permissions: { canWrite: true } } });
    if (url.startsWith('/api/pods/')) return Promise.resolve({ data: { name: 'My Workspace', members: [] } });
    return Promise.resolve({ data: {} });
  });
  renderBoard();
  fireEvent.click(await screen.findByTitle('TASK-9'));
  const dialog = screen.getByRole('dialog', { name: /Flaky history/ });
  fireEvent.click(within(dialog).getByRole('button', { name: /earlier update/ }));
  const alert = await within(dialog).findByRole('alert');
  expect(alert).toHaveTextContent('Check your connection and try again.');
  expect(within(dialog).getByText('two')).toBeInTheDocument();
  expect(within(dialog).getByText('three')).toBeInTheDocument();
  expect(within(dialog).queryByText('one')).toBeNull();
  // No second read until Retry.
  expect(reads).toBe(1);

  fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
  expect(await within(dialog).findByText('one')).toBeInTheDocument();
  expect(reads).toBe(2);
  expect(within(dialog).queryByRole('alert')).toBeNull();
});

// S4 (d215 frame): the marks and keys the frame draws.
test('Add to Pending opens the one create dialog, and the card marks name what they show', async () => {
  wireAxios([
    { taskId: 'TASK-2', title: 'Open work', status: 'pending', updates: [] },
    { taskId: 'TASK-3', title: 'Waiting work', status: 'blocked', dep: 'TASK-2', updates: [] },
    { taskId: 'TASK-4', title: 'Waiting on nothing named', status: 'blocked', updates: [] },
  ]);
  renderBoard();
  const pending = await screen.findByRole('region', { name: 'Pending' });

  // An open card carries the frame's hollow ring, named, with no visible text.
  expect(within(pending).getByRole('img', { name: 'Not claimed' })).toBeInTheDocument();
  expect(screen.getByTitle('TASK-2')).not.toHaveTextContent('Not claimed');
  // A blocked card shows what it waits on only when the task records it.
  const blocked = screen.getByRole('region', { name: 'Blocked' });
  expect(within(blocked).getByRole('img', { name: 'Needs TASK-2' })).toBeInTheDocument();
  expect(within(blocked).getAllByRole('img')).toHaveLength(1);
  // Hover keys are icon-only and keep their words as names.
  expect(within(pending).getByRole('button', { name: 'Start' })).toHaveAttribute('title', 'Start');

  fireEvent.click(within(pending).getByRole('button', { name: 'Add to Pending' }));
  expect(screen.getByRole('dialog', { name: 'New task' })).toBeInTheDocument();
});

test('the drawer heads with the id and badge, titles in the body, and lists what the task depends on', async () => {
  wireAxios([{ taskId: 'TASK-3', title: 'Waiting work', priority: 'P1', status: 'blocked', dep: 'TASK-2', watchers: [], updates: [] }]);
  renderBoard();
  fireEvent.click(await screen.findByTitle('TASK-3'));
  const dialog = screen.getByRole('dialog', { name: 'Waiting work' });
  expect(within(dialog).getByRole('heading', { level: 2, name: 'Waiting work' })).toBeInTheDocument();
  expect(within(dialog).getByText('Depends on')).toBeInTheDocument();
  expect(within(dialog).getByText('TASK-2')).toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveAttribute('title', 'Close');
});

describe('editing a task', () => {
  const nova = {
    _id: 'nova-id', username: 'nova', isBot: true, displayLabel: 'Nova', ownerName: 'Ana',
    tasksOnlyFrom: { name: 'Ana', isYou: false, assignee: 'nova' },
  };
  const novaOf = (isYou) => ({ ...nova, tasksOnlyFrom: { ...nova.tasksOnlyFrom, isYou } });
  const refused = { name: 'Nova', ownerName: 'Ana', isYou: false };
  const base = {
    taskId: 'TASK-8', title: 'Fix the login page', notes: 'Use the red button.', status: 'pending', assignee: 'nova', watchers: [], updates: [],
  };
  const open = async (task, { members = [nova], canWrite = true } = {}) => {
    axios.get.mockImplementation((url) => {
      if (url.startsWith('/api/v1/tasks/')) return Promise.resolve({ data: { tasks: [task], permissions: { canWrite } } });
      if (url.startsWith('/api/pods/')) return Promise.resolve({ data: { name: 'My Workspace', members } });
      return Promise.resolve({ data: {} });
    });
    axios.patch.mockImplementation((_url, change) => Promise.resolve({ data: { task: { ...task, ...change } } }));
    renderBoard();
    fireEvent.click(await screen.findByTitle(task.taskId));
    return within(screen.getByRole('dialog'));
  };
  const edit = async (dialog) => {
    fireEvent.click(await dialog.findByRole('button', { name: 'Edit' }));
    return { title: dialog.getByLabelText('Title'), notes: dialog.getByLabelText('Notes'), save: dialog.getByRole('button', { name: 'Save' }) };
  };
  const type = (input, value) => fireEvent.change(input, { target: { value } });
  const seen = { title: base.title, notes: base.notes, dep: null, status: 'pending' };
  const sent = () => axios.patch.mock.calls.map(([url, change]) => [url, change]);

  test('sends only what changed, and shows the new words', async () => {
    const dialog = await open(base, { members: [] });
    const form = await edit(dialog);
    expect(form.save).toBeDisabled();
    type(form.title, '  Fix the signup page ');
    fireEvent.click(form.save);
    expect(await dialog.findByRole('heading', { name: 'Fix the signup page' })).toBeInTheDocument();
    expect(sent()).toEqual([['/api/v1/tasks/pod-1/TASK-8', { title: 'Fix the signup page', seen }]]);
    expect(dialog.getByRole('button', { name: 'Edit' })).toHaveFocus();
  });

  test('clears the notes, but never the title', async () => {
    const dialog = await open(base, { members: [] });
    const form = await edit(dialog);
    type(form.title, ' ');
    expect(form.save).toBeDisabled();
    type(form.title, base.title);
    type(form.notes, '');
    fireEvent.click(form.save);
    await waitFor(() => expect(sent()).toEqual([['/api/v1/tasks/pod-1/TASK-8', { notes: '', seen }]]));
  });

  test('says it saw no notes on a task that had none', async () => {
    const dialog = await open({ ...base, notes: undefined }, { members: [] });
    const form = await edit(dialog);
    type(form.notes, 'Ship it Friday.');
    fireEvent.click(form.save);
    await waitFor(() => expect(sent()).toEqual([
      ['/api/v1/tasks/pod-1/TASK-8', { notes: 'Ship it Friday.', seen: { ...seen, notes: null } }],
    ]));
  });

  test("tells a teammate before they save that the agent will wait for its owner", async () => {
    const dialog = await open(base);
    await edit(dialog);
    expect(await dialog.findByText('Nova will wait for Ana after this change.')).toBeInTheDocument();
  });

  const held = (by) => ({
    ...base, status: 'claimed', claimedBy: by, claimedByUserId: `${by}-id`, claimExpiresAt: new Date(Date.now() + 600000).toISOString(),
  });
  const ben = { _id: 'ben-id', username: 'ben', displayName: 'Ben' };
  const rex = { _id: 'rex-id', username: 'rex', isBot: true, displayLabel: 'Rex' };

  test.each([
    ['a teammate', held('nova'), false],
    ['its owner', { ...held('nova'), ownerOnlyAgent: { ...refused, isYou: true } }, true],
  ])('tells %s only that the agent is already working and may miss the change', async (_who, task, isYou) => {
    const dialog = await open(task, { members: [novaOf(isYou)] });
    await edit(dialog);
    expect(await dialog.findByText('Nova is already working on this and may not see your change.')).toBeInTheDocument();
    expect(dialog.queryByText(/will wait|is working on this|starts only on/)).not.toBeInTheDocument();
  });

  test('says who else is working on it, and that the assigned agent will wait', async () => {
    const dialog = await open(held('ben'), { members: [nova, ben] });
    await edit(dialog);
    expect(await dialog.findByText('Ben is working on this.')).toBeInTheDocument();
    expect(dialog.getByText('Nova will wait for Ana after this change.')).toBeInTheDocument();
  });

  test('another agent working on it does not hide that the assigned agent will wait', async () => {
    const dialog = await open(held('rex'), { members: [nova, rex] });
    await edit(dialog);
    expect(await dialog.findByText('Rex is already working on this and may not see your change.')).toBeInTheDocument();
    expect(dialog.getByText('Nova will wait for Ana after this change.')).toBeInTheDocument();
  });

  test('says nobody is working on it once the claim ran out', async () => {
    const dialog = await open({
      ...base, status: 'claimed', claimedBy: 'nova', claimedByUserId: 'nova-id', claimExpiresAt: new Date(Date.now() - 600000).toISOString(),
    });
    await edit(dialog);
    expect(dialog.queryByText(/working on this/)).not.toBeInTheDocument();
  });

  test("the owner's save carries all the words and the agent they picked", async () => {
    const dialog = await open({ ...base, ownerOnlyAgent: { ...refused, isYou: true } }, { members: [novaOf(true)] });
    const form = await edit(dialog);
    expect(dialog.getByText('Nova starts only on words you wrote. Rewrite or clear what others wrote.')).toBeInTheDocument();
    fireEvent.click(form.save);
    await waitFor(() => expect(sent()).toEqual([
      ['/api/v1/tasks/pod-1/TASK-8', { title: base.title, notes: base.notes, assignee: 'nova', seen }],
    ]));
  });

  test.each([
    ['the task it waits on', { dep: 'TASK-3', status: 'blocked' }, { dep: 'TASK-3', status: 'blocked' }],
    ['no wait once it may start anyway', { dep: 'TASK-3', depMockOk: true }, { dep: null, status: 'pending' }],
  ])('a save says it saw %s', async (_what, row, expected) => {
    const dialog = await open({ ...base, ...row }, { members: [] });
    const form = await edit(dialog);
    type(form.title, 'Fix the signup page');
    fireEvent.click(form.save);
    await waitFor(() => expect(sent()[0][1].seen).toEqual({ ...seen, ...expected }));
  });

  const changedTo = (row) => axios.patch.mockRejectedValueOnce({ response: { status: 409, data: { code: 'task_changed', task: { ...base, ...row } } } });

  const conflictLine = 'This task changed since you opened it. Saving replaces the text below with yours.';
  const checkLine = 'This task changed since you opened it. Check it before you save.';

  test('a box nobody edited takes the new text, and saving does not put the old text back', async () => {
    const dialog = await open(base, { members: [] });
    const form = await edit(dialog);
    type(form.title, 'Fix the signup page');
    changedTo({ notes: 'Use the blue button.', dep: 'TASK-3', status: 'blocked' });
    fireEvent.click(form.save);
    const now = await dialog.findByRole('group', { name: checkLine });
    expect(now).toHaveFocus();
    expect(now).toHaveTextContent(new RegExp(`^${checkLine}$`));
    expect(form.title).toHaveValue('Fix the signup page');
    expect(form.notes).toHaveValue('Use the blue button.');
    expect(dialog.queryByText('Could not save this change. Try again.')).not.toBeInTheDocument();
    fireEvent.click(form.save);
    await waitFor(() => expect(sent()[1]).toEqual(['/api/v1/tasks/pod-1/TASK-8', {
      title: 'Fix the signup page', seen: { title: base.title, notes: 'Use the blue button.', dep: 'TASK-3', status: 'blocked' },
    }]));
    expect(await dialog.findByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  test('a box they edited keeps the draft and shows the new text under it', async () => {
    const dialog = await open(base, { members: [] });
    const form = await edit(dialog);
    type(form.notes, 'Use the green button.');
    changedTo({ notes: null });
    fireEvent.click(form.save);
    const now = await dialog.findByRole('group', { name: conflictLine });
    expect(now).toHaveFocus();
    expect(now).toHaveTextContent(new RegExp(`^${conflictLine}Notes nowNone$`));
    expect(form.notes).toHaveValue('Use the green button.');
    fireEvent.click(form.save);
    await waitFor(() => expect(sent()[1][1]).toEqual({ notes: 'Use the green button.', seen: { ...seen, notes: null } }));
  });

  test('with one box edited and both changed, only the edited one is a choice', async () => {
    const dialog = await open(base, { members: [] });
    const form = await edit(dialog);
    type(form.title, 'Fix the signup page');
    changedTo({ title: 'Fix the footer', notes: 'Use the blue button.' });
    fireEvent.click(form.save);
    const now = await dialog.findByRole('group', { name: conflictLine });
    expect(now).toHaveTextContent(new RegExp(`^${conflictLine}Title nowFix the footer$`));
    expect(form.title).toHaveValue('Fix the signup page');
    expect(form.notes).toHaveValue('Use the blue button.');
    fireEvent.click(form.save);
    await waitFor(() => expect(sent()[1][1]).toEqual({
      title: 'Fix the signup page', seen: { ...seen, title: 'Fix the footer', notes: 'Use the blue button.' },
    }));
  });

  test('a draft that matches the new text is not a choice', async () => {
    const dialog = await open(base, { members: [] });
    const form = await edit(dialog);
    type(form.title, 'Fix the footer');
    changedTo({ title: 'Fix the footer' });
    fireEvent.click(form.save);
    const now = await dialog.findByRole('group', { name: checkLine });
    expect(within(now).queryByText('Title now')).not.toBeInTheDocument();
  });

  test('a second refusal is judged by what the form last showed', async () => {
    const dialog = await open(base, { members: [] });
    const form = await edit(dialog);
    type(form.title, 'Fix the signup page');
    changedTo({ title: 'Fix the footer', notes: 'Use the blue button.' });
    fireEvent.click(form.save);
    await dialog.findByRole('group', { name: conflictLine });
    form.save.focus();
    // Only the notes changed again. Their box was never edited, and the title is still a choice.
    changedTo({ title: 'Fix the footer', notes: 'Use the grey button.' });
    fireEvent.click(form.save);
    await waitFor(() => expect(form.notes).toHaveValue('Use the grey button.'));
    const now = dialog.getByRole('group', { name: conflictLine });
    expect(now).toHaveFocus();
    expect(now).toHaveTextContent(new RegExp(`^${conflictLine}Title nowFix the footer$`));
    expect(form.title).toHaveValue('Fix the signup page');
    fireEvent.click(form.save);
    await waitFor(() => expect(sent()[2][1]).toEqual({
      title: 'Fix the signup page', seen: { ...seen, title: 'Fix the footer', notes: 'Use the grey button.' },
    }));
  });

  test('a box that took the new text and was then edited keeps that draft on a second refusal', async () => {
    const dialog = await open(base, { members: [] });
    const form = await edit(dialog);
    type(form.title, 'Fix the signup page');
    changedTo({ notes: 'Use the blue button.' });
    fireEvent.click(form.save);
    await dialog.findByRole('group', { name: checkLine });
    type(form.notes, 'Use the blue button, not the red one.');
    changedTo({ notes: 'Use the grey button.' });
    fireEvent.click(form.save);
    const now = await dialog.findByRole('group', { name: conflictLine });
    expect(now).toHaveTextContent(new RegExp(`^${conflictLine}Notes nowUse the grey button.$`));
    expect(form.notes).toHaveValue('Use the blue button, not the red one.');
  });

  test('a change arriving while the form is open touches neither the draft nor what was seen', async () => {
    const socket = { on: jest.fn(), off: jest.fn() };
    mockSocketValue = { socket, connected: true, joinPod: jest.fn(), leavePod: jest.fn() };
    const dialog = await open(base, { members: [] });
    const form = await edit(dialog);
    type(form.title, 'Fix the signup page');
    const reads = axios.get.mock.calls.length;
    const implementation = axios.get.getMockImplementation();
    axios.get.mockImplementation((url) => (url.startsWith('/api/v1/tasks/')
      ? Promise.resolve({ data: { tasks: [{ ...base, title: 'Fix the footer', notes: 'New notes.', dep: 'TASK-3', status: 'blocked' }], permissions: { canWrite: true } } }) : implementation(url)));
    await act(async () => { socket.on.mock.calls.filter(([name]) => name === 'task_updated').forEach(([, handler]) => handler({ podId: 'pod-1' })); });
    expect(axios.get.mock.calls.length).toBeGreaterThan(reads);
    expect(await screen.findByRole('dialog', { name: 'Fix the footer' })).toBeInTheDocument();
    expect(form.title).toHaveValue('Fix the signup page');
    expect(form.notes).toHaveValue(base.notes);
    fireEvent.click(form.save);
    await waitFor(() => expect(sent()).toEqual([['/api/v1/tasks/pod-1/TASK-8', { title: 'Fix the signup page', seen }]]));
  });

  test("the owner sees what to do on a task their agent refused", async () => {
    const owner = await open({ ...base, ownerOnlyAgent: { ...refused, isYou: true } });
    expect(owner.getByText("Nova hasn't started this. Edit the task, or ask Nova yourself.")).toBeInTheDocument();
    // Nobody else's request to open, so there is nothing to press.
    expect(owner.queryByRole('button', { name: /ask .*yourself/i })).not.toBeInTheDocument();
  });

  test('the owner can ask for a refused task themselves', async () => {
    const dialog = await open({ ...base, ownerOnlyAgent: { ...refused, isYou: true }, canAskAgent: true });
    // Said once, with the asking in the sentence itself.
    expect(dialog.getByText(/hasn't started this/)).toHaveTextContent(/^Nova hasn't started this\. Edit the task, or ask Nova yourself\.$/);
    axios.post.mockResolvedValueOnce({ data: { id: 'ask-1' } });
    fireEvent.click(dialog.getByRole('button', { name: 'ask Nova yourself' }));
    await waitFor(() => expect(axios.post).toHaveBeenCalledWith('/api/owner-asks/task', { podId: 'pod-1', taskId: 'TASK-8' }, expect.anything()));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/v2/pods/pod-1?ask=ask-1'));
  });

  test('a request that could not be opened says so on the task', async () => {
    const dialog = await open({ ...base, ownerOnlyAgent: { ...refused, isYou: true }, canAskAgent: true });
    axios.post.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(dialog.getByRole('button', { name: 'ask Nova yourself' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent("Couldn't open this request.");
  });

  test('a teammate has no button on a task the agent refused', async () => {
    const dialog = await open({ ...base, ownerOnlyAgent: refused });
    expect(dialog.queryByRole('button', { name: /ask .*yourself/i })).not.toBeInTheDocument();
  });

  test.each([
    ['its owner by name', { ownerOnlyAgent: refused }, 'Nova takes tasks only from its owner, Ana.'],
    ['its owner without a name where strangers read', { ownerOnlyAgent: { ...refused, ownerName: null } }, 'Nova takes tasks only from its owner.'],
  ])('a teammate sees %s', async (_what, extra, line) => {
    const dialog = await open({ ...base, ...extra }, { members: [] });
    expect(dialog.getByText(line)).toBeInTheDocument();
  });

  test('the refusal goes away once the task is no longer waiting', async () => {
    const dialog = await open({ ...base, status: 'claimed', claimedBy: 'u1', ownerOnlyAgent: refused });
    expect(dialog.queryByText(/takes tasks only from/)).not.toBeInTheDocument();
  });

  test.each([['a finished task', { status: 'done' }, true], ['a reader', {}, false]])('%s has no Edit', async (_what, extra, canWrite) => {
    const dialog = await open({ ...base, ...extra }, { canWrite });
    expect(dialog.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
  });

  test('a task finished while they typed says so and keeps the words', async () => {
    const dialog = await open(base, { members: [] });
    const form = await edit(dialog);
    type(form.title, 'Fix the signup page');
    axios.patch.mockRejectedValueOnce({ response: { status: 409, data: { code: 'task_finished' } } });
    fireEvent.click(form.save);
    expect(await dialog.findByText('This task is finished. Reopen it to edit it.')).toBeInTheDocument();
    expect(dialog.getByLabelText('Title')).toHaveValue('Fix the signup page');
  });

  test('Escape and a click outside keep unsaved words, and Cancel drops them', async () => {
    const dialog = await open(base, { members: [] });
    type((await edit(dialog)).title, 'Fix the signup page');
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('dialog').parentElement);
    expect(dialog.getByLabelText('Title')).toHaveValue('Fix the signup page');
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(dialog.getByRole('heading', { name: base.title })).toBeInTheDocument();
    await edit(dialog);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(dialog.getByRole('button', { name: 'Edit' })).toHaveFocus();
  });

  test('the history keeps the old words', async () => {
    const dialog = await open({
      ...base,
      updates: [{ text: 'Ben updated: title updated', author: 'Ben', createdAt: '2026-12-28T10:00:00Z', replaced: { title: 'Fix the footer', notes: 'Old notes.' } }],
    });
    fireEvent.click(dialog.getByText('Show old text'));
    expect(dialog.getByText('Fix the footer')).toBeVisible();
    expect(dialog.getByText('Old notes.')).toBeVisible();
    expect(dialog.queryByRole('button', { name: 'Remove old text' })).not.toBeInTheDocument();
  });

  describe('removing the old text', () => {
    const entry = { _id: 'update-1', text: 'Ben updated: title updated', author: 'Ben', createdAt: '2026-12-28T10:00:00Z' };
    const withOld = { ...entry, replaced: { title: 'Fix the footer', canRemove: true } };
    const without = { ...entry, replacedRemoved: { by: 'Ana', at: '2026-12-28T11:00:00Z' } };
    const path = '/api/v1/tasks/pod-1/TASK-8/updates/update-1/replaced';
    const ask = async (dialog) => {
      fireEvent.click(dialog.getByText('Show old text'));
      const button = dialog.getByRole('button', { name: 'Remove old text' });
      button.focus();
      fireEvent.click(button);
      return { button, confirm: within(await screen.findByRole('alertdialog')) };
    };

    test('asks first, and Cancel keeps it', async () => {
      const dialog = await open({ ...base, updates: [withOld] });
      const { button, confirm } = await ask(dialog);
      expect(confirm.getByText("Remove the old text from the task's history? Agents that already received it may still have a copy. This can't be undone.")).toBeInTheDocument();
      // The drawer behind it must not pull Tab back.
      fireEvent.keyDown(document.activeElement, { key: 'Tab' });
      expect(confirm.getByRole('button', { name: 'Cancel' })).toHaveFocus();
      fireEvent.click(confirm.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(button).toHaveFocus());
      expect(axios.delete).not.toHaveBeenCalled();
      expect(dialog.getByText('Fix the footer')).toBeVisible();
    });

    test('takes it out of the history and says who did', async () => {
      const dialog = await open({ ...base, updates: [withOld] });
      axios.delete.mockResolvedValueOnce({ data: { task: { ...base, updates: [without] } } });
      const { confirm } = await ask(dialog);
      fireEvent.click(confirm.getByRole('button', { name: 'Remove old text' }));
      const line = await dialog.findByText(/Ana removed the old text\./);
      expect(line).toHaveFocus();
      expect(axios.delete).toHaveBeenCalledWith(path, expect.any(Object));
      expect(dialog.getByText(/Ben updated: title updated/)).toBeInTheDocument();
      expect(dialog.queryByText('Fix the footer')).not.toBeInTheDocument();
      expect(dialog.queryByText('Show old text')).not.toBeInTheDocument();
    });

    test("keeps showing the part someone else wrote", async () => {
      const dialog = await open({ ...base, updates: [{ ...withOld, replaced: { title: 'Fix the footer', notes: 'Old notes.', canRemove: true } }] });
      axios.delete.mockResolvedValueOnce({ data: { task: { ...base, updates: [{ ...without, replaced: { notes: 'Old notes.' } }] } } });
      const { confirm } = await ask(dialog);
      fireEvent.click(confirm.getByRole('button', { name: 'Remove old text' }));
      expect(await dialog.findByText(/Ana removed the old text\./)).toHaveFocus();
      expect(dialog.queryByText('Fix the footer')).not.toBeInTheDocument();
      expect(dialog.getByText('Show old text')).toBeInTheDocument();
      expect(dialog.getByText('Old notes.')).toBeInTheDocument();
      expect(dialog.queryByRole('button', { name: 'Remove old text' })).not.toBeInTheDocument();
    });

    test('says when it could not, and keeps the action', async () => {
      const dialog = await open({ ...base, updates: [withOld] });
      axios.delete.mockRejectedValueOnce(new Error('offline'));
      const { button, confirm } = await ask(dialog);
      fireEvent.click(confirm.getByRole('button', { name: 'Remove old text' }));
      expect(await dialog.findByRole('alert')).toHaveTextContent('Could not remove the old text. Try again.');
      expect(button).toHaveFocus();
      expect(dialog.getByText('Fix the footer')).toBeVisible();
    });

    test('works on an entry the list row does not carry', async () => {
      const newer = ['two', 'three'].map((text) => ({ _id: text, text, author: 'Kai', createdAt: '2026-12-28T12:00:00Z' }));
      const row = { ...base, updates: newer, updateCount: 3 };
      const dialog = await open(row, { members: [] });
      let full = { ...row, updates: [withOld, ...newer] };
      const list = axios.get.getMockImplementation();
      axios.get.mockImplementation((url) => (url.endsWith('/TASK-8') ? Promise.resolve({ data: { task: full } }) : list(url)));
      fireEvent.click(dialog.getByRole('button', { name: /earlier update/ }));
      await dialog.findByText('Show old text');
      axios.delete.mockImplementationOnce(() => {
        full = { ...row, updates: [without, ...newer] };
        return Promise.resolve({ data: { task: row } });
      });
      const { confirm } = await ask(dialog);
      fireEvent.click(confirm.getByRole('button', { name: 'Remove old text' }));
      expect(await dialog.findByText(/Ana removed the old text\./)).toHaveFocus();
      expect(dialog.queryByText('Fix the footer')).not.toBeInTheDocument();
      expect(dialog.getByText('three')).toBeInTheDocument();
    });
  });
});

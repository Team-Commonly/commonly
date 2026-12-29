/* eslint-disable react/display-name */
import React from 'react';
import {
  act, fireEvent, render, screen, waitFor, within,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2Inspector, { INSPECTOR_OPEN_KEY, threadRowsFrom } from '../components/V2Inspector';
import V2Avatar from '../components/V2Avatar';

const mockNavigate = jest.fn();
const mockGet = jest.fn();
const mockPatch = jest.fn();

jest.mock('react-router-dom', () => {
  const actual = jest.requireActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

// F659: the hand-over body reads its options through the shared client.
jest.mock('../../utils/axiosConfig', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

jest.mock('../hooks/useV2Api', () => ({
  useV2Api: () => ({ get: mockGet, patch: mockPatch }),
}));

const detail = {
  pod: { _id: 'pod-1', name: 'Sharpen', type: 'team' },
  members: [],
  agents: [
    { agentName: 'wren', userId: 'wren-user-id', instanceId: 'default', displayName: 'Wren', status: 'working' },
    { agentName: 'kai', instanceId: 'default', displayName: 'Kai' },
  ],
  messages: [], loading: false, error: null, sendError: null,
  hasMore: false, loadingOlder: false, loadOlder: jest.fn(), refresh: jest.fn(), sendMessage: jest.fn(),
};

const inspectorElement = (props: Partial<React.ComponentProps<typeof V2Inspector>> = {}) => (
  <MemoryRouter>
    <V2Inspector
      detail={detail as any}
      attentionCount={1}
      attentionItems={[{
        id: 'decision-1', kind: 'decision', title: 'Slack default mode', actorName: 'Wren', podId: 'pod-1', messageId: 'message-7',
      }]}
      onOpenInvite={jest.fn()}
      {...props}
    />
  </MemoryRouter>
);
const renderInspector = (props: Partial<React.ComponentProps<typeof V2Inspector>> = {}) => render(inspectorElement(props));

describe('V2Inspector', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Most cases read a group's content, so they start with every group open.
    // The fold itself is covered by the 'panel fold' cases below.
    sessionStorage.setItem(INSPECTOR_OPEN_KEY, JSON.stringify(['needs-you', 'agents', 'files', 'join']));
    mockPatch.mockResolvedValue({ id: 'pod-1', joinPolicy: 'invite-only' });
    mockGet.mockImplementation((url: string) => {
      if (url === '/api/v1/tasks/pod-1?fields=taskId,title,status,assignee,updatedAt') {
        return Promise.resolve({ tasks: [
          { taskId: 'TASK-131', title: 'Build the card', status: 'in_progress', assignee: 'kai' },
          { taskId: 'TASK-132', title: 'Verify the card', status: 'pending' },
          { taskId: 'TASK-130', title: 'Ship the event', status: 'done' },
        ] });
      }
      if (url.startsWith('/api/artifacts?podId=pod-1')) {
        return Promise.resolve({ items: [
          { id: 'f1', fileName: 'x1.png', name: 'walk-1440.png', kind: 'image', createdAt: new Date(Date.now() - 5 * 60000).toISOString() },
          { id: 'f2', fileName: 'x2.md', name: 'plan.md', kind: 'doc', createdAt: new Date(Date.now() - 3 * 3600000).toISOString() },
        ], total: 7 });
      }
      return Promise.resolve({});
    });
  });

  test('panel fold: Needs you starts open, the rest are closed rows that open on demand', async () => {
    sessionStorage.removeItem(INSPECTOR_OPEN_KEY);
    renderInspector({
      currentUserId: 'owner-1',
      detail: { ...detail, pod: { ...detail.pod, createdBy: { _id: 'owner-1' }, joinPolicy: 'open' } } as any,
    });
    const folds = ['Needs you', 'Agents', 'Files', 'Who can join']
      .map((name) => screen.getByRole('button', { name: new RegExp(`^${name}`) }));
    // The d215 frame opens Needs you; every other group is one closed row.
    expect(folds[0]).toHaveAttribute('aria-expanded', 'true');
    folds.slice(1).forEach((fold) => expect(fold).toHaveAttribute('aria-expanded', 'false'));
    expect(await screen.findByText('Slack default mode')).toBeInTheDocument();
    // Counts ride the rows; a closed group's content stays out of the DOM.
    expect(folds[0]).toHaveAccessibleName('Needs you 1');
    expect(folds[1]).toHaveAccessibleName('Agents 2');
    expect(await screen.findByRole('button', { name: 'Files 7' })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Invite-only' })).not.toBeInTheDocument();

    fireEvent.click(folds[3]);
    expect(folds[3]).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('radio', { name: 'Invite-only' })).toBeInTheDocument();
    expect(JSON.parse(sessionStorage.getItem(INSPECTOR_OPEN_KEY) || '[]')).toEqual(['needs-you', 'join']);
    fireEvent.click(folds[0]);
    // The group body closes by size, inert, then unmounts when its animation ends.
    const closing = screen.getByText('Slack default mode').closest('.v2-fold') as Element;
    expect(closing).toHaveClass('v2-fold--closing');
    fireEvent.animationEnd(closing);
    expect(screen.queryByText('Slack default mode')).not.toBeInTheDocument();
    // Closing it sticks for the session.
    expect(JSON.parse(sessionStorage.getItem(INSPECTOR_OPEN_KEY) || '[]')).toEqual(['join']);
  });

  test('a session that closed Needs you keeps it closed', () => {
    sessionStorage.setItem(INSPECTOR_OPEN_KEY, JSON.stringify([]));
    renderInspector();
    expect(screen.getByRole('button', { name: /^Needs you/ })).toHaveAttribute('aria-expanded', 'false');
    sessionStorage.removeItem(INSPECTOR_OPEN_KEY);
  });

  test('section titles carry no mono captions', () => {
    renderInspector();
    expect(screen.queryByText(/agents in/)).not.toBeInTheDocument();
    expect(screen.queryByText(/files in/)).not.toBeInTheDocument();
    expect(screen.queryByText('pod settings')).not.toBeInTheDocument();
  });

  test('members and manage are icon buttons in the panel head', () => {
    const onOpenInvite = jest.fn();
    renderInspector({ onOpenInvite });
    const members = screen.getByRole('button', { name: 'Members' });
    const manage = screen.getByRole('button', { name: 'Manage agents' });
    expect(members).toHaveAttribute('title', 'Members');
    expect(manage).toHaveAttribute('title', 'Manage agents');
    expect(members.querySelector('svg')).toBeTruthy();
    expect(members.closest('.v2-workspace-inspector__head')).toBeTruthy();
    expect(document.querySelector('.v2-workspace-inspector__foot')).toBeNull();
  });

  test('Who can join is a segment that calls the same join-policy API the radios did', async () => {
    const refresh = jest.fn().mockResolvedValue(undefined);
    renderInspector({
      currentUserId: 'owner-1',
      detail: { ...detail, pod: { ...detail.pod, createdBy: { _id: 'owner-1' }, joinPolicy: 'invite-only' }, refresh } as any,
    });
    const group = screen.getByRole('radiogroup', { name: 'Who can join' });
    expect(group).toHaveClass('v2-seg');
    const open = screen.getByRole('radio', { name: 'Open to join' });
    expect(open).toHaveTextContent('Open');
    expect(screen.getByRole('radio', { name: 'Invite-only' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(open);
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/api/pods/pod-1/join-policy', { joinPolicy: 'open' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(screen.getByRole('radio', { name: 'Open to join' })).toHaveAttribute('aria-checked', 'true');
  });

  test('owner can make an open pod invite-only in pod settings', async () => {
    const refresh = jest.fn().mockResolvedValue(undefined);
    renderInspector({
      currentUserId: 'owner-1',
      detail: { ...detail, pod: { ...detail.pod, createdBy: { _id: 'owner-1' }, joinPolicy: 'open' }, refresh } as any,
    });
    fireEvent.click(screen.getByRole('radio', { name: 'Invite-only' }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/api/pods/pod-1/join-policy', { joinPolicy: 'invite-only' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  test('pod settings list Open to join before Invite-only', () => {
    renderInspector({
      currentUserId: 'owner-1',
      detail: { ...detail, pod: { ...detail.pod, createdBy: { _id: 'owner-1' }, joinPolicy: 'open' } } as any,
    });
    const join = screen.getByRole('radiogroup', { name: 'Who can join' });
    expect(within(join).getAllByRole('radio').map((radio) => radio.getAttribute('aria-label') || radio.textContent)).toEqual([
      'Open to join',
      'Invite-only',
    ]);
  });

  test('the head switches between the pod and its threads, newest activity first (TASK-734)', () => {
    const messages = [
      { id: '10', content: 'Older root', created_at: '2026-10-31T01:00:00Z', user: { username: 'ada' }, thread_root_id: null },
      { id: '11', content: 'reply', created_at: '2026-10-31T01:05:00Z', user: { username: 'bo' }, thread_root_id: 10 },
      { id: '20', content: 'Newer   root\nsecond line', created_at: '2026-10-31T02:00:00Z', user: { username: 'cy' }, thread_root_id: null },
      { id: '21', content: 'reply', created_at: '2026-10-31T02:10:00Z', user: { username: 'ada' }, thread_root_id: '20' },
      // A reply whose root is outside the loaded window has no text to show.
      { id: '31', content: 'orphan', created_at: '2026-10-31T03:00:00Z', user: { username: 'ada' }, thread_root_id: 30 },
    ];
    expect(threadRowsFrom(messages as any).map((row) => [row.rootId, row.author, row.snippet])).toEqual([
      ['20', 'cy', 'Newer root second line'],
      ['10', 'ada', 'Older root'],
    ]);

    renderInspector({ detail: { ...detail, messages } as any });
    expect(screen.getByRole('heading', { name: /Needs you/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Thread' }));
    expect(screen.queryByRole('heading', { name: /Needs you/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^cy/ }));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/pods/pod-1#message-20');
  });

  test('a reconciled root is found by its Postgres id and listed by the id its anchor uses', () => {
    const messages = [
      { id: '6a1f00000000000000000001', pgId: '40', content: 'Migrated root', created_at: '2026-10-31T01:00:00Z', user: { username: 'ada' }, thread_root_id: null },
      { id: '41', pgId: '41', content: 'reply', created_at: '2026-10-31T01:05:00Z', user: { username: 'bo' }, thread_root_id: 40 },
    ];
    expect(threadRowsFrom(messages as any).map((row) => [row.rootId, row.snippet])).toEqual([
      ['6a1f00000000000000000001', 'Migrated root'],
    ]);
  });

  test('a thread whose first message was deleted says so, and names nobody', () => {
    const messages = [
      { id: '10', content: 'This message was deleted.', message_type: 'system', payload: { kind: 'system-action', action: 'message-deleted' }, created_at: '2026-12-29T01:00:00Z', user: { username: 'ada' }, thread_root_id: null },
      { id: '11', content: 'reply', created_at: '2026-12-29T01:05:00Z', user: { username: 'bo' }, thread_root_id: 10 },
    ];
    // The words are chosen when the row renders, so they follow the app language.
    expect(threadRowsFrom(messages as any)).toEqual([
      { rootId: '10', author: '', snippet: '', lastAt: '2026-12-29T01:05:00Z', deleted: true },
    ]);
    renderInspector({ detail: { ...detail, messages } as any });
    fireEvent.click(screen.getByRole('radio', { name: 'Thread' }));
    const row = screen.getByRole('button', { name: /This message was deleted\./ });
    expect(row).not.toHaveTextContent('ada');
  });

  test('the threads view says so when the pod has none', () => {
    renderInspector();
    fireEvent.click(screen.getByRole('radio', { name: 'Thread' }));
    expect(screen.getByText('No threads in the loaded messages.')).toBeInTheDocument();
  });

  test('opening another pod puts the panel back on the pod view', () => {
    const view = renderInspector();
    fireEvent.click(screen.getByRole('radio', { name: 'Thread' }));
    expect(screen.getByRole('radio', { name: 'Thread' })).toBeChecked();
    view.rerender(
      <MemoryRouter>
        <V2Inspector
          detail={{ ...detail, pod: { ...detail.pod, _id: 'pod-2' } } as any}
          attentionCount={0}
          attentionItems={[]}
          onOpenInvite={jest.fn()}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('radio', { name: 'Pod' })).toBeChecked();
  });

  test('the open panel carries its own Hide panel key', () => {
    const onClose = jest.fn();
    renderInspector({ onClose });
    fireEvent.click(screen.getByRole('button', { name: 'Hide panel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('non-owner cannot see the join-policy controls', () => {
    renderInspector({
      currentUserId: 'another-user',
      detail: { ...detail, pod: { ...detail.pod, createdBy: { _id: 'owner-1' }, joinPolicy: 'open' } } as any,
    });
    expect(screen.queryByRole('radio', { name: 'Invite-only' })).not.toBeInTheDocument();
  });

  test('renders the files pane from the same artifacts query with podId fixed, and links to all of them', async () => {
    renderInspector();
    expect(await screen.findByRole('heading', { name: 'Files 7' })).toBeInTheDocument();
    const row = await screen.findByRole('button', { name: 'walk-1440.png 5m' });
    expect(row).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'plan.md 3h' })).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledWith('/api/artifacts?podId=pod-1&limit=5');
    fireEvent.click(screen.getByRole('button', { name: 'All 7 files' }));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/artifacts?podId=pod-1');
    // A file row opens the file: an image in the lightbox, not a name search.
    fireEvent.click(row);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalledWith(expect.stringContaining('q=walk-1440.png'));
  });

  test('says no files yet when the pod has none', async () => {
    mockGet.mockImplementation((url: string) => Promise.resolve(url.startsWith('/api/artifacts') ? { items: [], total: 0 } : {}));
    renderInspector();
    expect(await screen.findByText('no files yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /All \d+ files/ })).not.toBeInTheDocument();
  });

  test('renders the same generated agent face as chat', async () => {
    renderInspector();
    await screen.findByText('Slack default mode');
    render(<V2Avatar name="Wren in chat" kind="agent" seed="wren-user-id" tone="flat" />);
    expect(screen.getByRole('img', { name: 'Wren' })).toHaveAttribute(
      'src', screen.getByRole('img', { name: 'Wren in chat' }).getAttribute('src'),
    );
  });

  test('renders the two artboard cards from the pod’s existing data', async () => {
    renderInspector();

    expect(screen.getByRole('heading', { name: 'Agents 2' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Needs you 1' })).toBeInTheDocument();
    // board · today left the inspector (ruling 66311): the board has its own tab.
    expect(screen.queryByRole('heading', { name: 'board · today' })).not.toBeInTheDocument();
    expect(await screen.findByText('Slack default mode')).toBeInTheDocument();
    expect(screen.getByText('needs you · Slack default mode')).toBeInTheDocument();
    expect(screen.getByText('working · Build the card')).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
  });

  // F704: a row's server-written text renders from its key, in the list and
  // in the agent's status line; the stored English is only the fallback.
  test('renders an attention row from its key, in the list and the agent status', async () => {
    renderInspector({ attentionItems: [{
      id: 'msg-9', kind: 'blocked', title: 'stored English', detail: 'stored detail', actorName: 'Wren', podId: 'pod-1',
      i18n: {
        title: { key: 'blocked', params: { name: 'Wren' } },
        detail: { key: 'stalledConnectDetail', params: { name: 'Wren' } },
      },
    }] as any });

    expect(await screen.findByText('Wren is blocked')).toBeInTheDocument();
    expect(screen.getByText('needs you · Wren is blocked')).toBeInTheDocument();
    expect(screen.getByText(/Nothing is running Wren/)).toBeInTheDocument();
    expect(screen.queryByText('stored English')).not.toBeInTheDocument();
  });

  test('uses the resolved agent label while matching attention under an old profile ID', () => {
    renderInspector({ detail: { ...detail, agents: [{
      agentName: 'scout', instanceId: 'default', displayName: 'Scout',
      profile: { displayName: 'u1a9e5ecede' },
    }] } as any, attentionItems: [{
      id: 'legacy-request', kind: 'decision', title: 'Legacy request',
      actorName: 'u1a9e5ecede', podId: 'pod-1',
    }] });

    expect(screen.getAllByText('Scout')).toHaveLength(2);
    expect(screen.getByRole('button', { name: /Scout needs you · Legacy request/ })).toBeInTheDocument();
    expect(screen.queryByText('u1a9e5ecede')).not.toBeInTheDocument();
  });

  test('an agent that never connected reads as that, not as idle', () => {
    renderInspector({ detail: { ...detail, agents: [{
      agentName: 'lark', instanceId: 'default', displayName: 'Lark', connection: { state: 'never' },
    }] } as any, attentionCount: 0, attentionItems: [] });

    expect(screen.getByRole('button', { name: /Lark Not connected yet/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Lark idle/ })).not.toBeInTheDocument();
  });

  test('a task someone started for it does not make a never-connected agent read as working', async () => {
    mockGet.mockImplementation((url: string) => Promise.resolve(url === '/api/v1/tasks/pod-1?fields=taskId,title,status,assignee,updatedAt'
      ? { tasks: [{ taskId: 'TASK-1', title: 'Queued for Lark', status: 'in_progress', assignee: 'lark' }] }
      : { items: [], total: 0 }));
    renderInspector({ detail: { ...detail, agents: [{
      agentName: 'lark', instanceId: 'default', displayName: 'Lark', connection: { state: 'never' },
    }] } as any, attentionCount: 0, attentionItems: [] });

    await screen.findByText('no files yet');
    expect(screen.getByRole('button', { name: /Lark Not connected yet/ })).toBeInTheDocument();
  });

  test('labels a per-user agent by its resolved name, never its instance id or agentName', () => {
    renderInspector({ detail: { ...detail, agents: [{
      agentName: 'scout', instanceId: 'ubd1004e0d7', displayName: 'Scout',
    }] } as any, attentionCount: 0, attentionItems: [] });

    expect(screen.getByRole('button', { name: /Scout idle/ })).toBeInTheDocument();
    expect(screen.queryByText('ubd1004e0d7')).not.toBeInTheDocument();
    expect(screen.queryByText('scout')).not.toBeInTheDocument();
  });

  test('labels an agent with no roster name generically, never by its runtime name', () => {
    renderInspector({ detail: { ...detail, agents: [{
      agentName: 'openclaw', instanceId: 'pixel',
    }] } as any, attentionCount: 0, attentionItems: [] });

    expect(screen.getByRole('button', { name: /Agent idle/ })).toBeInTheDocument();
    expect(screen.queryByText('openclaw')).not.toBeInTheDocument();
  });

  test('names a working agent with no roster name generically, never with an empty label', async () => {
    mockGet.mockResolvedValue({ tasks: [] });
    renderInspector({ detail: { ...detail, agents: [{
      agentName: 'openclaw', instanceId: 'pixel', status: 'working',
    }] } as any, attentionCount: 0, attentionItems: [] });

    expect(await screen.findByText('Nothing. Agent is working.')).toBeInTheDocument();
    expect(screen.queryByText(/openclaw/)).not.toBeInTheDocument();
  });

  test('does not assign anonymous attention to an agent without a profile name', () => {
    renderInspector({ detail: { ...detail, agents: [{
      agentName: 'scout', instanceId: 'default', displayName: 'Scout',
    }] } as any, attentionItems: [{
      id: 'human-question', kind: 'decision', title: 'Human question', podId: 'pod-1',
    }] });

    expect(screen.getByText('Human question')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Scout idle/ })).toBeInTheDocument();
  });

  test('names an attention item by the agent it matches, never by its agentName or instance id', () => {
    renderInspector({ detail: { ...detail, agents: [{
      agentName: 'scout', instanceId: 'ubd1004e0d7', displayName: 'Scout',
    }] } as any, attentionItems: [{
      id: 'scout-request', kind: 'decision', title: 'Scout request',
      actorName: 'scout', podId: 'pod-1',
    }] });

    expect(document.querySelector('.v2-workspace-inspector__actor')?.textContent).toBe('Scout');
    expect(screen.queryByText('scout')).not.toBeInTheDocument();
    expect(screen.queryByText('ubd1004e0d7')).not.toBeInTheDocument();
  });

  test('names an unmatched attention actor generically, never by its raw id', () => {
    renderInspector({ detail: { ...detail, agents: [{
      agentName: 'scout', instanceId: 'ubd1004e0d7', displayName: 'Scout',
    }] } as any, attentionItems: [{
      id: 'orphan-request', kind: 'decision', title: 'Orphan request',
      actorName: 'u1a9e5ecede', podId: 'pod-1',
    }] });

    expect(document.querySelector('.v2-workspace-inspector__actor')?.textContent).toBe('Agent');
    expect(screen.queryByText('u1a9e5ecede')).not.toBeInTheDocument();
  });

  // F713: a person's row named the person, not "Agent".
  test.each([
    ['their id', { actorName: 'Someone', actorUserId: 'u-bea' }],
    ['their handle', { actorName: 'walk-core-b' }],
  ])('names a person in the pod by the name they chose, matched by %s', (_label, actor) => {
    renderInspector({ detail: { ...detail, members: [
      { _id: 'u-bea', username: 'walk-core-b', displayName: 'Bea Ruiz' },
    ] } as any, attentionItems: [{
      id: 'msg-1', kind: 'mention', title: 'walk-core-b mentioned you', podId: 'pod-1', ...actor,
    }] });

    expect(document.querySelector('.v2-workspace-inspector__actor')?.textContent).toBe('Bea Ruiz');
  });

  test('names a person with no chosen name by their handle', () => {
    renderInspector({ detail: { ...detail, members: [{ _id: 'u-dan', username: 'dan' }] } as any, attentionItems: [{
      id: 'msg-2', kind: 'mention', title: 'dan mentioned you', actorName: 'dan', actorUserId: 'u-dan', podId: 'pod-1',
    }] });

    expect(document.querySelector('.v2-workspace-inspector__actor')?.textContent).toBe('dan');
  });

  // An author who left: the id matches nobody, and a member who happens to
  // share the row's name isn't named for them.
  test.each([
    ['an uninstalled agent\'s name', 'scout'],
    ['the fallback author name', 'Someone'],
  ])('a row whose author left never names a member who shares %s', (_label, actorName) => {
    renderInspector({ detail: { ...detail, members: [
      { _id: 'u-other', username: actorName.toLowerCase(), displayName: 'Not The Author' },
    ] } as any, attentionItems: [{
      id: 'gone-1', kind: 'decision', title: 'Request', actorName, actorUserId: 'u-left', podId: 'pod-1',
    }] });

    expect(document.querySelector('.v2-workspace-inspector__actor')?.textContent).toBe('Agent');
    expect(screen.queryByText('Not The Author')).not.toBeInTheDocument();
  });

  // A bot member isn't a person: an agent the roster doesn't list stays generic.
  test('a bot member the roster does not list keeps the generic label', () => {
    renderInspector({ detail: { ...detail, members: [
      { _id: 'u-bot', username: 'u1a9e5ecede', isBot: true },
    ] } as any, attentionItems: [{
      id: 'orphan-2', kind: 'decision', title: 'Orphan request', actorName: 'u1a9e5ecede', actorUserId: 'u-bot', podId: 'pod-1',
    }] });

    expect(document.querySelector('.v2-workspace-inspector__actor')?.textContent).toBe('Agent');
    expect(screen.queryByText('u1a9e5ecede')).not.toBeInTheDocument();
  });

  test('labels an agent whose profile name is only its agentName generically', () => {
    renderInspector({ detail: { ...detail, agents: [{
      agentName: 'scout', instanceId: 'ubd1004e0d7', profile: { displayName: 'scout' },
    }] } as any, attentionCount: 0, attentionItems: [] });

    expect(screen.getByRole('button', { name: /Agent idle/ })).toBeInTheDocument();
    expect(screen.queryByText('scout')).not.toBeInTheDocument();
  });

  test('does not assign an unowned active task to an agent without a profile name', async () => {
    mockGet.mockImplementation((url: string) => Promise.resolve(url === '/api/v1/tasks/pod-1?fields=taskId,title,status,assignee,updatedAt'
      ? { tasks: [{ taskId: 'TASK-1', title: 'Unowned work', status: 'claimed' }] }
      : { items: [], total: 0 }));
    renderInspector({ detail: { ...detail, agents: [{
      agentName: 'scout', instanceId: 'default', displayName: 'Scout',
    }] } as any, attentionCount: 0, attentionItems: [] });

    await screen.findByText('no files yet');
    expect(screen.getByRole('button', { name: /Scout idle/ })).toBeInTheDocument();
  });

  test('the agents label is a word and a count, never the room name', () => {
    renderInspector({ detail: { ...detail, pod: { ...detail.pod, name: 'Sharpen · decision loop' } } as any });

    expect(screen.getByRole('heading', { name: 'Agents 2' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /decision loop|sharpen/i })).not.toBeInTheDocument();
  });

  test('links attention, profile, invite, and manage exits without legacy tabs', async () => {
    const onOpenInvite = jest.fn();
    renderInspector({ onOpenInvite });

    fireEvent.click(await screen.findByRole('button', { name: 'Slack default mode Wren' }));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/pods/pod-1#message-message-7');

    fireEvent.click(screen.getByRole('button', { name: /Wren needs you/ }));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/agent/wren/default');

    fireEvent.click(screen.getByRole('button', { name: 'Members' }));
    expect(onOpenInvite).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Manage agents' }));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/agents');
  });

  // F370 #5: the pod's Agents fold adds an agent with this pod already chosen,
  // and only where Bring your own can select it: a member, invites on, and a
  // pod that isn't public or DM-shaped.
  test('the Agents fold adds an agent to this pod, only where Bring your own can pick it', () => {
    const memberId = 'u1';
    const withMe = { ...detail, members: [{ _id: memberId, username: 'sam' }] };
    const view = renderInspector({ currentUserId: memberId, detail: withMe as any });
    fireEvent.click(screen.getByTestId('inspector-add-agent'));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/agents/byo?pod=pod-1');
    expect(screen.getByTestId('inspector-add-agent')).toHaveTextContent('Add an agent');
    view.unmount();
    const hidden: Array<Partial<React.ComponentProps<typeof V2Inspector>>> = [
      { currentUserId: memberId, detail: withMe as any, onOpenInvite: undefined },
      { currentUserId: 'not-a-member', detail: withMe as any },
      { currentUserId: memberId, detail: { ...withMe, pod: { ...detail.pod, publicRead: true } } as any },
      { currentUserId: memberId, detail: { ...withMe, pod: { ...detail.pod, type: 'agent-admin' } } as any },
    ];
    hidden.forEach((props) => {
      const next = renderInspector(props);
      expect(screen.queryByTestId('inspector-add-agent')).toBeNull();
      next.unmount();
    });
  });

  test('lists this pod\'s own queue rows even when the global slice misses them', async () => {
    mockGet.mockImplementation((url: string) => Promise.resolve(url.startsWith('/api/activity/decision-queue?podId=pod-1')
      ? { items: [{ id: 'pod-row', kind: 'decision', title: 'Pod-only decision', podId: 'pod-1' }] }
      : { tasks: [] }));
    renderInspector({ attentionCount: 1, attentionItems: [] });
    expect(await screen.findByText('Pod-only decision')).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledWith('/api/activity/decision-queue?podId=pod-1&limit=50');
  });

  test('a handover offer opens Activity at its row, where Accept and Decline are', async () => {
    mockGet.mockImplementation((url: string) => Promise.resolve(url.startsWith('/api/activity/decision-queue?podId=pod-1')
      ? { items: [{
        id: 'transfer-1', attentionItemId: 'row-9', sourceType: 'ownership_transfer', kind: 'approval',
        title: 'Ana wants to hand you Team', podId: 'pod-1',
      }] }
      : { tasks: [] }));
    renderInspector({ attentionCount: 1, attentionItems: [] });

    fireEvent.click(await screen.findByRole('button', { name: /Ana wants to hand you Team/ }));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/activity?item=row-9');
    expect(mockNavigate).not.toHaveBeenCalledWith(expect.stringContaining('/v2/pods/'));
  });

  test('F372: two requests from one person read apart by their detail, on the same row', async () => {
    mockGet.mockImplementation((url: string) => Promise.resolve(url.startsWith('/api/activity/decision-queue?podId=pod-1')
      ? { items: [
        { id: 'r1', kind: 'approval', title: 'Ben asked Nova', detail: 'draft a welcome note', podId: 'pod-1' },
        { id: 'r2', kind: 'approval', title: 'Ben asked Nova', detail: 'list the open questions', podId: 'pod-1' },
      ] }
      : { tasks: [] }));
    renderInspector({ attentionCount: 2, attentionItems: [] });
    const first = await screen.findByTitle('Ben asked Nova: draft a welcome note');
    const second = screen.getByTitle('Ben asked Nova: list the open questions');
    expect(first).toHaveTextContent('Ben asked Nova · draft a welcome note');
    expect(second).toHaveTextContent('Ben asked Nova · list the open questions');
    // Oldest first, as the queue returned them.
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // F659: the owner can hand the pod to another member; nobody else sees it.
  test('the owner gets a fold to hand the pod on, which reads who can take it only when opened', async () => {
    const client = (jest.requireMock('../../utils/axiosConfig') as { default: { get: jest.Mock } }).default;
    client.get.mockResolvedValue({ data: { candidates: [{ id: 'u-ben', name: 'Ben' }], pending: null } });
    sessionStorage.removeItem(INSPECTOR_OPEN_KEY);
    renderInspector({
      currentUserId: 'owner-1',
      detail: { ...detail, pod: { ...detail.pod, createdBy: { _id: 'owner-1' }, joinPolicy: 'open' } } as any,
    });
    const fold = screen.getByRole('button', { name: /^Hand this pod to someone/ });
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(client.get).not.toHaveBeenCalledWith('/api/ownership-transfers/options', expect.anything());
    fireEvent.click(fold);
    expect(await screen.findByLabelText('Who gets it')).toBeInTheDocument();
    expect(client.get).toHaveBeenCalledWith('/api/ownership-transfers/options', { params: { kind: 'pod', podId: 'pod-1' } });
  });

  test('a member who doesn\'t own the pod sees no hand-over fold', () => {
    renderInspector({
      currentUserId: 'another-user',
      detail: { ...detail, pod: { ...detail.pod, createdBy: { _id: 'owner-1' }, joinPolicy: 'open' } } as any,
    });
    expect(screen.queryByRole('button', { name: /^Hand this pod to someone/ })).not.toBeInTheDocument();
  });

  test('members see the join policy as read-only text, not a segment', () => {
    renderInspector({
      currentUserId: 'another-user',
      detail: { ...detail, pod: { ...detail.pod, createdBy: { _id: 'owner-1' }, joinPolicy: 'invite-only' } } as any,
    });
    expect(screen.queryByRole('radiogroup', { name: 'Who can join' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Who can join/ })).toBeInTheDocument();
    expect(screen.getByText('Invite-only')).toBeInTheDocument();
  });

  test('falls back to the shared queue slice when this pod\'s queue read is rejected', async () => {
    mockGet.mockImplementation((url: string) => (url.startsWith('/api/activity/decision-queue')
      ? Promise.reject(new Error('down'))
      : Promise.resolve({ tasks: [] })));
    renderInspector({ attentionCount: 1, attentionItems: [{ id: 'shared', kind: 'decision', title: 'Shared slice item', podId: 'pod-1' }] });
    expect(await screen.findByText('Shared slice item')).toBeInTheDocument();
  });

  test('does not render a stale attention item from another pod', async () => {
    mockGet.mockResolvedValue({ tasks: [] });
    renderInspector({ attentionCount: 0, attentionItems: [{ id: 'other', kind: 'decision', title: 'Other pod', podId: 'pod-2' }] });
    await waitFor(() => expect(screen.getByText('Nothing. Wren is working.')).toBeInTheDocument());
    expect(screen.queryByText('Other pod')).not.toBeInTheDocument();
  });

  test('uses the settled-workspace empty copy when no agent is working', async () => {
    mockGet.mockImplementation(() => Promise.resolve({ items: [], tasks: [] }));
    renderInspector({ detail: { ...detail, agents: [] } as any, attentionCount: 0, attentionItems: [] });

    expect(await screen.findByText('Nothing open.')).toBeInTheDocument();
  });

  test('does not claim nothing open when this pod falls outside the display cap', async () => {
    renderInspector({ attentionCount: 83, attentionItems: [] });
    fireEvent.click(await screen.findByRole('button', { name: '83 waiting on you' }));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/activity');
    expect(screen.queryByText(/Nothing/)).not.toBeInTheDocument();
  });
});

// ADR-038 (F657): one line under an agent whose owner shares where it's
// working with this pod, from the thread's agent-states rows.
describe('V2Inspector: where agents are working', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.setItem(INSPECTOR_OPEN_KEY, JSON.stringify(['agents']));
    mockGet.mockResolvedValue({});
  });
  const work = (extra = {}) => ({
    repo: 'github.com/team/app', branch: 'feature/login', paths: ['src/auth.ts'], pathsTruncated: false,
    untrackedCount: 0, receivedAt: new Date().toISOString(), ownerName: 'Ana', viewerOwns: false, ...extra,
  });

  it('shows the line under the agent it belongs to, and none under the others', () => {
    renderInspector({ agentStates: [{ agentName: 'wren', instanceId: 'default', state: 'listening', work: work() }] });
    const line = screen.getByRole('button', { name: 'Where Wren is working' });
    expect(line).toHaveTextContent('team/app · feature/login · 1 file');
    expect(screen.queryByRole('button', { name: 'Where Kai is working' })).not.toBeInTheDocument();
    // The agent row still opens the agent; the line is its own button.
    fireEvent.click(line);
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(screen.getByText('src/auth.ts')).toBeInTheDocument();
  });

  it('names the other agent by its label in the collision sentence when the viewer owns one', () => {
    const overlap = { paths: ['src/auth.ts'], with: [{ agentName: 'kai', instanceId: 'default', ownerName: 'Ben' }] };
    renderInspector({ agentStates: [
      { agentName: 'wren', instanceId: 'default', work: work({ overlap }) },
      { agentName: 'kai', instanceId: 'default', work: work({ viewerOwns: true, overlap: { paths: ['src/auth.ts'], with: [{ agentName: 'wren', instanceId: 'default' }] } }) },
    ] });
    fireEvent.click(screen.getByRole('button', { name: 'Where Wren is working' }));
    expect(screen.getByText('Wren and Kai both changed src/auth.ts.')).toBeInTheDocument();
  });

  it('shows no line without agent states, or for a row with no readable work', () => {
    const { unmount } = renderInspector();
    expect(screen.queryByRole('button', { name: /is working$/ })).not.toBeInTheDocument();
    unmount();
    renderInspector({ agentStates: [{ agentName: 'wren', instanceId: 'default', work: { paths: 'nope' } }] });
    expect(screen.queryByRole('button', { name: /is working$/ })).not.toBeInTheDocument();
  });

  // The server stops sending a record after 20 minutes. When no new read comes
  // to replace it, the inspector drops it 20 minutes after it first showed it.
  // The record's own time isn't compared with this browser's clock, which can
  // be off: a record the server just sent shows whatever the clock says.
  it('drops a record 20 minutes after it first showed with no new read, whatever this clock says', () => {
    jest.useFakeTimers();
    try {
      const start = Date.parse('2026-12-06T10:00:00.000Z');
      jest.setSystemTime(start);
      const states = (receivedAt: string) => [{ agentName: 'wren', instanceId: 'default', work: work({ receivedAt }) }];
      // Reported "25 minutes ago" by this clock, which runs fast: the server just sent it, so it shows.
      const { rerender } = renderInspector({ agentStates: states(new Date(start - 25 * 60_000).toISOString()) });
      expect(screen.getByRole('button', { name: 'Where Wren is working' })).toBeInTheDocument();

      act(() => { jest.advanceTimersByTime(19 * 60_000); });
      expect(screen.getByRole('button', { name: 'Where Wren is working' })).toBeInTheDocument();
      act(() => { jest.advanceTimersByTime(2 * 60_000); });
      expect(screen.queryByRole('button', { name: 'Where Wren is working' })).not.toBeInTheDocument();

      // A new report starts its own 20 minutes.
      rerender(inspectorElement({ agentStates: states(new Date(start).toISOString()) }));
      expect(screen.getByRole('button', { name: 'Where Wren is working' })).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  // The layout unmounts the inspector when it's hidden and keeps the rows.
  // It keeps when each report first showed too, so reopening never starts a
  // dropped report's 20 minutes again.
  it('a record dropped before the inspector was hidden stays dropped when it opens again', () => {
    jest.useFakeTimers();
    try {
      const start = Date.parse('2026-12-06T10:00:00.000Z');
      jest.setSystemTime(start);
      const workFirstSeen = { current: new Map<string, number>() };
      const states = (receivedAt: string) => [{ agentName: 'wren', instanceId: 'default', work: work({ receivedAt }) }];
      const old = states(new Date(start).toISOString());
      const { unmount } = renderInspector({ agentStates: old, workFirstSeen });
      expect(screen.getByRole('button', { name: 'Where Wren is working' })).toBeInTheDocument();
      act(() => { jest.advanceTimersByTime(21 * 60_000); });
      expect(screen.queryByRole('button', { name: 'Where Wren is working' })).not.toBeInTheDocument();
      unmount();

      const { rerender } = renderInspector({ agentStates: old, workFirstSeen });
      expect(screen.queryByRole('button', { name: 'Where Wren is working' })).not.toBeInTheDocument();
      // A new report still starts its own 20 minutes.
      rerender(inspectorElement({ agentStates: states(new Date(start + 21 * 60_000).toISOString()), workFirstSeen }));
      expect(screen.getByRole('button', { name: 'Where Wren is working' })).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  // A pod change swaps the rows. Going back to the pod shows the same report,
  // and its 20 minutes run from when this browser first saw it, not again.
  it('a report seen before a pod change keeps its first-seen time when the pod comes back', () => {
    jest.useFakeTimers();
    try {
      const start = Date.parse('2026-12-06T10:00:00.000Z');
      jest.setSystemTime(start);
      const workFirstSeen = { current: new Map<string, number>() };
      const report = [{ agentName: 'wren', instanceId: 'default', work: work({ receivedAt: new Date(start).toISOString() }) }];
      const { rerender } = renderInspector({ agentStates: report, workFirstSeen });
      expect(screen.getByRole('button', { name: 'Where Wren is working' })).toBeInTheDocument();

      // Another pod, with nobody working.
      act(() => { jest.advanceTimersByTime(5 * 60_000); });
      rerender(inspectorElement({ agentStates: [], workFirstSeen }));
      // Back again: the same report still shows, on its first 20 minutes.
      act(() => { jest.advanceTimersByTime(5 * 60_000); });
      rerender(inspectorElement({ agentStates: report, workFirstSeen }));
      expect(screen.getByRole('button', { name: 'Where Wren is working' })).toBeInTheDocument();
      act(() => { jest.advanceTimersByTime(11 * 60_000); });
      expect(screen.queryByRole('button', { name: 'Where Wren is working' })).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  // ADR-038 §5: an overlap needs both records shown. Kai's report first showed
  // at minute 0 and Wren's newer one at minute 19, so at minute 21 Kai's goes
  // and takes the overlap with it; Wren's line stays.
  it('a peer whose record dropped takes the overlap with it', () => {
    jest.useFakeTimers();
    try {
      const start = Date.parse('2026-12-06T10:00:00.000Z');
      jest.setSystemTime(start);
      const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
      const kai = { agentName: 'kai', instanceId: 'default', work: work({ receivedAt: at(0) }) };
      const { rerender } = renderInspector({ agentStates: [
        { agentName: 'wren', instanceId: 'default', work: work({ receivedAt: at(0) }) }, kai,
      ] });
      act(() => { jest.advanceTimersByTime(19 * 60_000); });
      const overlap = { paths: ['src/auth.ts'], with: [{ agentName: 'kai', instanceId: 'default', ownerName: 'Ben' }] };
      rerender(inspectorElement({ agentStates: [
        { agentName: 'wren', instanceId: 'default', work: work({ receivedAt: at(19), viewerOwns: true, overlap }) }, kai,
      ] }));
      fireEvent.click(screen.getByRole('button', { name: 'Where Wren is working' }));
      expect(screen.getByText('Wren and Kai both changed src/auth.ts.')).toBeInTheDocument();

      act(() => { jest.advanceTimersByTime(2 * 60_000); });
      expect(screen.queryByRole('button', { name: 'Where Kai is working' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Where Wren is working' })).toBeInTheDocument();
      expect(screen.queryByText(/both changed/)).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  // With two peers, the one still shown keeps its part of the overlap: Kai
  // (src/auth.ts) drops at minute 21, and Pip (src/login.ts) stays.
  it('of two peers, the one still shown keeps only the paths it shared', () => {
    jest.useFakeTimers();
    try {
      const start = Date.parse('2026-12-06T10:00:00.000Z');
      jest.setSystemTime(start);
      const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
      const withPip = { ...detail, agents: [...detail.agents, { agentName: 'pip', instanceId: 'default', displayName: 'Pip' }] };
      const kai = { agentName: 'kai', instanceId: 'default', work: work({ receivedAt: at(0), paths: ['src/auth.ts'] }) };
      const { rerender } = renderInspector({ detail: withPip as any, agentStates: [kai] });
      act(() => { jest.advanceTimersByTime(19 * 60_000); });
      const overlap = {
        paths: ['src/auth.ts', 'src/login.ts'],
        with: [{ agentName: 'kai', instanceId: 'default' }, { agentName: 'pip', instanceId: 'default' }],
      };
      rerender(inspectorElement({ detail: withPip as any, agentStates: [
        { agentName: 'wren', instanceId: 'default', work: work({ receivedAt: at(19), viewerOwns: true, paths: ['src/auth.ts', 'src/login.ts'], overlap }) },
        kai,
        { agentName: 'pip', instanceId: 'default', work: work({ receivedAt: at(19), paths: ['src/login.ts'] }) },
      ] }));
      fireEvent.click(screen.getByRole('button', { name: 'Where Wren is working' }));
      expect(screen.getByText(/^Wren, Kai and Pip changed some of the same files/)).toBeInTheDocument();

      act(() => { jest.advanceTimersByTime(2 * 60_000); });
      expect(screen.queryByRole('button', { name: 'Where Kai is working' })).not.toBeInTheDocument();
      expect(screen.getByText('Wren and Pip both changed src/login.ts.')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  // F712: with each peer's own shared paths, the owner reads one sentence per
  // peer. When Kai drops, Pip's sentence keeps only paths still on screen, even
  // if the server listed more for it.
  it('with per-peer paths, each peer keeps its own sentence, narrowed to what is still shown', () => {
    jest.useFakeTimers();
    try {
      const start = Date.parse('2026-12-06T10:00:00.000Z');
      jest.setSystemTime(start);
      const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
      const withPip = { ...detail, agents: [...detail.agents, { agentName: 'pip', instanceId: 'default', displayName: 'Pip' }] };
      const kai = { agentName: 'kai', instanceId: 'default', work: work({ receivedAt: at(0), paths: ['src/auth.ts'] }) };
      const { rerender } = renderInspector({ detail: withPip as any, agentStates: [kai] });
      act(() => { jest.advanceTimersByTime(19 * 60_000); });
      const overlap = {
        paths: ['src/auth.ts', 'src/login.ts'],
        with: [
          { agentName: 'kai', instanceId: 'default', paths: ['src/auth.ts'] },
          // More than Pip's shown record holds: only src/login.ts is Pip's.
          { agentName: 'pip', instanceId: 'default', paths: ['src/auth.ts', 'src/login.ts'] },
        ],
      };
      rerender(inspectorElement({ detail: withPip as any, agentStates: [
        { agentName: 'wren', instanceId: 'default', work: work({ receivedAt: at(19), viewerOwns: true, paths: ['src/auth.ts', 'src/login.ts'], overlap }) },
        kai,
        { agentName: 'pip', instanceId: 'default', work: work({ receivedAt: at(19), paths: ['src/login.ts'] }) },
      ] }));
      fireEvent.click(screen.getByRole('button', { name: 'Where Wren is working' }));
      expect(screen.getByText('Wren and Kai both changed src/auth.ts.')).toBeInTheDocument();
      expect(screen.getByText('Wren and Pip both changed src/login.ts.')).toBeInTheDocument();
      expect(screen.queryByText(/some of the same files/)).not.toBeInTheDocument();

      act(() => { jest.advanceTimersByTime(2 * 60_000); });
      expect(screen.queryByRole('button', { name: 'Where Kai is working' })).not.toBeInTheDocument();
      expect(screen.getByText('Wren and Pip both changed src/login.ts.')).toBeInTheDocument();
      expect(screen.queryByText(/Kai both changed/)).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });
});

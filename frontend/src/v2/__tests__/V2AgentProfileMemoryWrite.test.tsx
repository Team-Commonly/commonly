import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import V2AgentProfile from '../agents/V2AgentProfile';
import i18n, { i18nReady } from '../../i18n';

jest.mock('axios', () => {
  const profileClient = { get: jest.fn(), post: jest.fn() };
  return {
    __esModule: true,
    default: { create: jest.fn(() => profileClient) },
    __profileClient: profileClient,
  };
});
jest.mock('../../utils/avatarUtils', () => ({
  presetCharacterOptions: jest.fn(() => []),
}));
jest.mock('../components/V2Avatar', () => ({
  __esModule: true,
  default: () => null,
}));

const profileClient = (jest.requireMock('axios') as { __profileClient: { get: jest.Mock; post: jest.Mock } }).__profileClient;

// V2App passes `shell` when the viewer is signed in; a stand-in marks where it wraps.
const shell = (page: React.ReactNode) => <div data-testid="app-shell">{page}</div>;

const renderProfile = (signedIn = false) => render(
  <MemoryRouter initialEntries={['/v2/agent/claude-code/observer']}>
    <Routes>
      <Route path="/v2/agent/:agentName/:instanceId" element={<V2AgentProfile shell={signedIn ? shell : undefined} />} />
    </Routes>
  </MemoryRouter>,
);

// The profile route is unauthenticated, so its one Memory line says only when
// the agent last saved (d215 s-agent-profile), never the kind or the section
// name. The owner/admin memory view keeps the exact section.
const profilePayload = (lastAgentWrite: unknown) => ({
  data: {
    agent: {
      agentName: 'claude-code',
      instanceId: 'observer',
      displayName: 'Observer',
      profilePicture: 'default',
      runtime: null,
      officialAgent: false,
      capabilities: [],
    },
    skills: [],
    pods: { count: 0, public: [] },
    memory: { has: true, entryCount: 2, lastAgentWrite },
    activity: [],
  },
});
const twoHoursAgo = () => new Date(Date.now() - (2 * 60 * 60 * 1000)).toISOString();

describe('V2AgentProfile memory-write visibility', () => {
  beforeAll(async () => {
    await i18nReady;
    await i18n.changeLanguage('en');
  });

  beforeEach(() => {
    window.localStorage.clear();
    jest.clearAllMocks();
    profileClient.get.mockImplementation((url: string) => {
      if (url.startsWith('/api/agent-memory/')) return Promise.reject(new Error('not owner'));
      return Promise.resolve(profilePayload({ kind: 'durable', updatedAt: twoHoursAgo() }));
    });
    profileClient.post.mockResolvedValue({ data: { room: { _id: 'room-scout' } } });
  });

  it('says when the agent last saved, in one line', async () => {
    renderProfile();

    expect(await screen.findByTestId('agent-profile-memory')).toHaveTextContent(
      /^2 memories, each kept in the pod it was written in\. Last saved \d+h ago\.$/,
    );
  });

  it('reports a housekeeping write without naming the kind or the section', async () => {
    profileClient.get.mockImplementation((url: string) => {
      if (url.startsWith('/api/agent-memory/')) return Promise.reject(new Error('not owner'));
      return Promise.resolve(profilePayload({ kind: 'bookkeeping', updatedAt: twoHoursAgo() }));
    });
    renderProfile();

    expect(await screen.findByTestId('agent-profile-memory')).toHaveTextContent(/Last saved \d+h ago\.$/);
    // No kind or section name reaches this page.
    expect(screen.queryByText(/bookkeeping|Runtime metadata|Deduplication state|Long-term memory/)).toBeNull();
  });

  // F775: after pods kept their own notes, most memory is pod notes, which
  // totalEntries (envelope sections) doesn't count. The index's noteCount does.
  it('shows the owner line and the open link when the only memory is pod notes', async () => {
    window.localStorage.setItem('token', 'owner-token');
    profileClient.get.mockImplementation((url: string) => {
      if (url.startsWith('/api/agent-memory/')) return Promise.resolve({ data: {
        viewerRole: 'owner', totalEntries: 0, noteCount: 3, sections: [],
      } });
      if (url.startsWith('/api/registry/agents/claude-code/manage-settings')) return Promise.resolve({ data: {} });
      return Promise.resolve(profilePayload(null));
    });
    renderProfile(true);
    const line = await screen.findByTestId('agent-profile-memory');
    expect(line).toHaveTextContent(/3 notes\./);
    // Pod notes aren't in sections, so the line never counts sections for them.
    expect(line).not.toHaveTextContent(/in \d+ sections?/);
    expect(screen.getByRole('link', { name: 'Open memory' })).toHaveAttribute('href', '/v2/agents/claude-code/observer/memory');
    expect(screen.queryByText('No memory recorded yet.')).toBeNull();
  });

  it('counts sections and pod notes together without naming a section count', async () => {
    window.localStorage.setItem('token', 'owner-token');
    profileClient.get.mockImplementation((url: string) => {
      if (url.startsWith('/api/agent-memory/')) return Promise.resolve({ data: {
        viewerRole: 'owner', totalEntries: 2, noteCount: 3,
        sections: [{ key: 'long_term', label: 'Long-term', kind: 'long_term', notes: [] }],
        lastAgentWrite: { section: 'long_term', updatedAt: new Date().toISOString() },
      } });
      if (url.startsWith('/api/registry/agents/claude-code/manage-settings')) return Promise.resolve({ data: {} });
      return Promise.resolve(profilePayload(null));
    });
    renderProfile(true);
    const line = await screen.findByTestId('agent-profile-memory');
    expect(line).toHaveTextContent(/5 notes\. Last saved/);
    expect(line).not.toHaveTextContent(/in 1 section/);
  });

  const memoryIndexIs = (index: Record<string, unknown>) => {
    window.localStorage.setItem('token', 'owner-token');
    profileClient.get.mockImplementation((url: string) => {
      if (url.startsWith('/api/agent-memory/')) return Promise.resolve({ data: index });
      if (url.startsWith('/api/registry/agents/claude-code/manage-settings')) return Promise.resolve({ data: {} });
      return Promise.resolve(profilePayload(null));
    });
  };

  // F775: a driver can save memory sections for a pod with no notes there.
  // The profile used to say "No memory recorded yet." while the Memory page showed them.
  it('shows memory and its open link for an agent whose only memory is what a driver saved in one pod', async () => {
    memoryIndexIs({
      viewerRole: 'owner', totalEntries: 0, noteCount: 0, sections: [],
      podNotes: [{ podId: 'p1', total: 0, sections: true }],
    });
    renderProfile(true);
    const line = await screen.findByTestId('agent-profile-memory');
    expect(line).toHaveTextContent('It saved memory in 1 pod.');
    expect(screen.getByRole('link', { name: 'Open memory' })).toBeInTheDocument();
    expect(screen.queryByText('No memory recorded yet.')).toBeNull();
  });

  // F775: pod members read what the agent saved in their pod, so "only you and
  // admins" would overstate how private it is.
  it('says pod members can read what it saved in their pod, and keeps the owner-only line otherwise', async () => {
    memoryIndexIs({
      viewerRole: 'owner', totalEntries: 0, noteCount: 3, sections: [],
      podNotes: [{ podId: 'p1', total: 3, sections: false }],
    });
    const { unmount } = renderProfile(true);
    const line = await screen.findByTestId('agent-profile-memory');
    expect(line).toHaveTextContent('Members of a pod can read what it saved in that pod, and admins can read its Identity section. Only you can read the rest.');
    // Not the owner-only line, which opens its sentence with admins.
    expect(line).not.toHaveTextContent(/(^|\. )Admins can read/);
    unmount();

    memoryIndexIs({
      viewerRole: 'owner', totalEntries: 2, noteCount: 0,
      sections: [{ key: 'long_term', label: 'Long-term', kind: 'long_term', notes: [] }],
      podNotes: [],
    });
    renderProfile(true);
    const ownerOnly = await screen.findByTestId('agent-profile-memory');
    expect(ownerOnly).toHaveTextContent('Admins can read its Identity section. Only you can read the rest.');
    expect(ownerOnly).not.toHaveTextContent('Members of a pod');
  });

  it('in Chinese, the pod-sections line and the pod privacy line read in Chinese', async () => {
    memoryIndexIs({
      viewerRole: 'owner', totalEntries: 0, noteCount: 0, sections: [],
      podNotes: [{ podId: 'p1', total: 0, sections: true }, { podId: 'p2', total: 0, sections: true }],
    });
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    try {
      renderProfile(true);
      const line = await screen.findByTestId('agent-profile-memory');
      expect(line).toHaveTextContent('它在 2个 Pod 里保存了记忆。');
      expect(line).toHaveTextContent('各 Pod 的成员能查看它在该 Pod 里保存的记忆；管理员能查看它的「身份」部分；其余记忆只有你能查看。');
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  it('still says none when the index holds no sections and no notes', async () => {
    window.localStorage.setItem('token', 'owner-token');
    profileClient.get.mockImplementation((url: string) => {
      if (url.startsWith('/api/agent-memory/')) return Promise.resolve({ data: {
        viewerRole: 'owner', totalEntries: 0, noteCount: 0, sections: [],
      } });
      if (url.startsWith('/api/registry/agents/claude-code/manage-settings')) return Promise.resolve({ data: {} });
      return Promise.resolve(profilePayload(null));
    });
    renderProfile(true);
    expect(await screen.findByText('No memory recorded yet.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open memory' })).toBeNull();
  });

  it('shows an owner the revoked connection and a single Reconnect action', async () => {
    window.localStorage.setItem('token', 'owner-token');
    profileClient.get.mockImplementation((url: string) => {
      if (url.startsWith('/api/agent-memory/')) return Promise.resolve({ data: {
        viewerRole: 'owner', totalEntries: 0, sections: [], pods: [{ id: 'pod-1', name: 'Workspace' }],
      } });
      if (url.startsWith('/api/registry/agents/claude-code/manage-settings')) return Promise.resolve({ data: {
        writablePodId: 'pod-1',
      } });
      if (url === '/api/registry/pods/pod-1/agents') return Promise.resolve({ data: { agents: [{
        name: 'claude-code', instanceId: 'observer', runtime: { runtimeType: 'webhook' },
        connection: { state: 'revoked', lastSeenAt: null },
      }] } });
      return Promise.resolve(profilePayload(null));
    });
    renderProfile(true);
    expect(await screen.findByTestId('agent-profile-connection'))
      .toHaveTextContent('Disconnected: key revoked');
    expect(screen.getByRole('link', { name: 'Reconnect' }))
      .toHaveAttribute('href', '/v2/agents/byo?pod=pod-1&name=claude-code&instanceId=observer&reconnect=1');
    expect(screen.queryByRole('button', { name: 'Talk to Observer' })).toBeNull();
  });

  it('uses the installer-owned pod when another pod appears first in the memory index', async () => {
    window.localStorage.setItem('token', 'owner-token');
    profileClient.get.mockImplementation((url: string) => {
      if (url.startsWith('/api/agent-memory/')) return Promise.resolve({ data: {
        viewerRole: 'owner', totalEntries: 0, sections: [],
        pods: [{ id: 'other-pod', name: 'Other team' }, { id: 'own-pod', name: 'Workspace' }],
      } });
      if (url.startsWith('/api/registry/agents/claude-code/manage-settings')) return Promise.resolve({ data: {
        installations: [{ podId: 'other-pod', podName: 'Other team' }], writablePodId: 'own-pod',
      } });
      if (url === '/api/registry/pods/own-pod/agents') return Promise.resolve({ data: { agents: [{
        name: 'claude-code', instanceId: 'observer', runtime: { runtimeType: 'wrapper' },
        connection: { state: 'stale', lastSeenAt: new Date(Date.now() - 7 * 60000).toISOString() },
      }] } });
      return Promise.resolve(profilePayload(null));
    });
    renderProfile(true);
    expect(await screen.findByRole('link', { name: 'Reconnect' }))
      .toHaveAttribute('href', '/v2/agents/byo?pod=own-pod&name=claude-code&instanceId=observer&reconnect=1&mode=machine');
    expect(profileClient.get.mock.calls.some(([url]) => url === '/api/registry/pods/other-pod/agents')).toBe(false);
  });

  it('does not offer Reconnect to a signed-in pod member without management access', async () => {
    window.localStorage.setItem('token', 'member-token');
    renderProfile(true);
    expect(await screen.findByRole('heading', { name: 'Observer' })).toBeInTheDocument();
    await waitFor(() => expect(profileClient.get).toHaveBeenCalledWith(
      '/api/agent-memory/claude-code/observer',
      { headers: { Authorization: 'Bearer member-token' } },
    ));
    expect(profileClient.get.mock.calls.some(([url]) => url.startsWith('/api/registry/pods/'))).toBe(false);
    expect(screen.queryByRole('link', { name: 'Reconnect' })).toBeNull();
  });

  it('opens the same 1:1 room endpoint for a signed-in visitor', async () => {
    window.localStorage.setItem('token', 'viewer-token');
    renderProfile(true);

    fireEvent.click(await screen.findByRole('button', { name: 'Talk to Observer' }));

    await waitFor(() => expect(profileClient.post).toHaveBeenCalledWith(
      '/api/agents/runtime/room',
      { agentName: 'claude-code', instanceId: 'observer' },
      { headers: { Authorization: 'Bearer viewer-token' } },
    ));
  });

  it('keeps room-endpoint diagnostics off the profile page', async () => {
    window.localStorage.setItem('token', 'viewer-token');
    profileClient.post.mockRejectedValue({
      response: { data: { message: 'Multiple installations found. Specify instanceId.' } },
    });
    renderProfile(true);

    fireEvent.click(await screen.findByRole('button', { name: 'Talk to Observer' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The 1:1 with this agent could not be opened.',
    );
    expect(screen.queryByText('Multiple installations found. Specify instanceId.')).not.toBeInTheDocument();
  });

  it('says why when no shared owner hosts the agent', async () => {
    window.localStorage.setItem('token', 'viewer-token');
    profileClient.post.mockRejectedValue({
      response: { status: 403, data: { code: 'hosted_no_shared_owner', message: 'server text' } },
    });
    renderProfile(true);

    fireEvent.click(await screen.findByRole('button', { name: 'Talk to Observer' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Join a pod where someone hosts it to talk to it.');
    expect(screen.queryByText('server text')).not.toBeInTheDocument();
  });

  it('says why in the app language, not in English', async () => {
    window.localStorage.setItem('token', 'viewer-token');
    profileClient.post.mockRejectedValue({
      response: { status: 403, data: { code: 'hosted_no_shared_owner', message: 'server text' } },
    });
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    try {
      renderProfile(true);

      fireEvent.click(await screen.findByRole('button', { name: '与 Observer 对话' }));

      expect(await screen.findByRole('alert')).toHaveTextContent('你所在的 Pod 里没有人托管这个智能体。');
      expect(screen.queryByText('server text')).not.toBeInTheDocument();
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });
});

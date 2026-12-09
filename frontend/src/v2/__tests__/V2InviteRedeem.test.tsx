// @ts-nocheck
import React from 'react';
import {
  fireEvent, render, screen, waitFor,
} from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import V2InviteRedeem from '../components/V2InviteRedeem';

const mockApi = {
  get: jest.fn(),
  post: jest.fn(),
  patch: jest.fn(),
  del: jest.fn(),
};

jest.mock('../../context/AuthContext', () => ({
  useAuth: () => ({
    isAuthenticated: true,
    loading: false,
    token: 'jwt',
    currentUser: { _id: 'user-1', username: 'Sam' },
  }),
}));

jest.mock('../hooks/useV2Api', () => ({
  useV2Api: () => mockApi,
}));

describe('V2InviteRedeem', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockApi.get.mockResolvedValue({
      token: 'a'.repeat(32),
      pod: {
        _id: 'private-1',
        name: 'Private room',
        type: 'agent-dm',
        memberCount: 2,
      },
      alreadyMember: false,
      expiresAt: null,
    });
  });

  test('explains that a private 1:1 conversation cannot accept invite redemption', async () => {
    mockApi.post.mockRejectedValue({
      response: {
        status: 403,
        data: {
          code: 'dm_membership_refused',
          msg: 'server detail',
        },
      },
    });
    render(
      <MemoryRouter initialEntries={[`/v2/invite/${'a'.repeat(32)}`]}>
        <Routes>
          <Route path="/v2/invite/:token" element={<V2InviteRedeem />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Join Private room' }));

    await waitFor(() => {
      expect(screen.getByText("This is a private 1:1 conversation — it can't be joined with an invite link.")).toBeInTheDocument();
    });
  });

  test('does not call someone else\'s default workspace your private workspace', async () => {
    mockApi.get.mockResolvedValueOnce({
      token: 'a'.repeat(32),
      pod: { _id: 'other-workspace', name: 'My Workspace', description: 'Your private workspace', type: 'chat', memberCount: 2 },
      alreadyMember: false,
      isOwner: false,
    });
    render(
      <MemoryRouter initialEntries={[`/v2/invite/${'a'.repeat(32)}`]}>
        <Routes><Route path="/v2/invite/:token" element={<V2InviteRedeem />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('A private workspace shared with you')).toBeInTheDocument();
    expect(screen.queryByText('Your private workspace')).not.toBeInTheDocument();
  });

  test('does the same for a default workspace made in Chinese', async () => {
    mockApi.get.mockResolvedValueOnce({
      token: 'a'.repeat(32),
      pod: { _id: 'other-workspace', name: '我的工作空间', description: '你的私人工作空间', type: 'chat', memberCount: 2 },
      alreadyMember: false,
      isOwner: false,
    });
    render(
      <MemoryRouter initialEntries={[`/v2/invite/${'a'.repeat(32)}`]}>
        <Routes><Route path="/v2/invite/:token" element={<V2InviteRedeem />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('A private workspace shared with you')).toBeInTheDocument();
    expect(screen.queryByText('你的私人工作空间')).not.toBeInTheDocument();
  });

  test('does the same after the owner renames the pod, since the description stays', async () => {
    mockApi.get.mockResolvedValueOnce({
      token: 'a'.repeat(32),
      pod: { _id: 'other-workspace', name: 'Launch notes', description: 'Your private workspace', type: 'chat', memberCount: 2 },
      alreadyMember: false,
      isOwner: false,
    });
    render(
      <MemoryRouter initialEntries={[`/v2/invite/${'a'.repeat(32)}`]}>
        <Routes><Route path="/v2/invite/:token" element={<V2InviteRedeem />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('A private workspace shared with you')).toBeInTheDocument();
    expect(screen.queryByText('Your private workspace')).not.toBeInTheDocument();
  });

  test('keeps the owner\'s private-workspace description on their own invite', async () => {
    mockApi.get.mockResolvedValueOnce({
      token: 'a'.repeat(32),
      pod: { _id: 'own-workspace', name: 'My Workspace', description: 'Your private workspace', type: 'chat', memberCount: 1 },
      alreadyMember: true,
      isOwner: true,
    });
    render(
      <MemoryRouter initialEntries={[`/v2/invite/${'a'.repeat(32)}`]}>
        <Routes><Route path="/v2/invite/:token" element={<V2InviteRedeem />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Your private workspace')).toBeInTheDocument();
    expect(screen.queryByText('A private workspace shared with you')).not.toBeInTheDocument();
  });
  // F781: the pod's thread offers a one-time "ask its agent" hint after a join
  // that added the person; a repeat join, already a member, offers none.
  const joinOnce = async (alreadyMember) => {
    sessionStorage.clear();
    mockApi.get.mockResolvedValue({
      token: 'b'.repeat(32), pod: { _id: 'team-1', name: 'Launch', type: 'team', memberCount: 2 }, alreadyMember: false,
    });
    mockApi.post.mockResolvedValue({ ok: true, alreadyMember, pod: { _id: 'team-1' } });
    render(
      <MemoryRouter initialEntries={[`/v2/invite/${'b'.repeat(32)}`]}>
        <Routes>
          <Route path="/v2/invite/:token" element={<V2InviteRedeem />} />
          <Route path="/v2/pods/:podId" element={<p>pod page</p>} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /join launch/i }));
    await screen.findByText('pod page');
  };

  test('a join that adds the person marks the pod for the ask hint', async () => {
    await joinOnce(false);
    expect(sessionStorage.getItem('v2.inviteJoin.joined')).toBe('team-1');
  });

  test('a join by someone already in the pod marks nothing', async () => {
    await joinOnce(true);
    expect(sessionStorage.getItem('v2.inviteJoin.joined')).toBeNull();
  });
});

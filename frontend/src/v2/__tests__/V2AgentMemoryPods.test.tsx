// @ts-nocheck
// F775 (ADR-003 amendment): the owner's Memory page groups notes by where they
// live, shows a pod the viewer isn't in only as a count, and only the owner deletes.
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import V2AgentMemory from '../agents/V2AgentMemory';

jest.mock('axios', () => {
  const mock = {
    get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
  };
  return { __esModule: true, default: mock, ...mock };
});
const axios = jest.requireMock('axios').default;

const POD_IN = '507f1f77bcf86cd799439011';
const POD_OUT = '507f1f77bcf86cd799439022';
const index = (viewerRole) => ({
  viewerRole,
  totalEntries: 0,
  sections: [],
  podNotes: [
    {
      podId: POD_IN, name: 'Launch room', type: 'team', installed: true, total: 2, pending: 1, canDelete: viewerRole === 'owner',
      notes: [
        { id: 'n1', text: 'Ship on Friday', date: null, status: 'confirmed', fromKind: 'owner' },
        { id: 'n2', text: 'Use the blue logo', date: null, status: 'unconfirmed', fromKind: 'person', fromName: 'ben' },
      ],
    },
    {
      podId: POD_OUT, name: viewerRole === 'owner' ? 'Old project' : null, type: 'team', installed: false, total: 3, pending: 0,
      canDelete: viewerRole === 'owner',
    },
  ],
  ownerNotes: viewerRole === 'owner' ? [{ id: 'o1', text: 'Call me Sam', date: null, status: 'confirmed', fromKind: 'owner' }] : [],
  fromBefore: { notes: viewerRole === 'owner' ? [{ id: 'h1', text: 'Old memory line', date: null, status: 'unconfirmed', fromKind: 'unknown' }] : [] },
  memoryOffPods: [{ podId: '507f1f77bcf86cd799439033', name: 'Public lobby' }],
});

const renderPage = () => render(
  <MemoryRouter initialEntries={['/v2/agents/maya/default/memory']}>
    <Routes>
      <Route path="/v2/agents/:agentName/:instanceId/memory" element={<V2AgentMemory />} />
    </Routes>
  </MemoryRouter>,
);

const respond = (memory) => {
  axios.get.mockImplementation(async (url) => {
    if (url.startsWith('/api/agent-memory/')) return { data: memory };
    return { data: {} };
  });
};

beforeEach(() => { jest.clearAllMocks(); });

describe('notes by pod', () => {
  it('shows each group, labels sources, and marks a pod it left and one where notes are off', async () => {
    respond(index('owner'));
    renderPage();
    expect(await screen.findByText('In each pod')).toBeInTheDocument();
    expect(screen.getByText('Ship on Friday')).toBeInTheDocument();
    expect(screen.getAllByText('From you')).toHaveLength(2);
    expect(screen.getByText('From @ben · Unconfirmed')).toBeInTheDocument();
    expect(screen.getByText('Old project')).toBeInTheDocument();
    expect(screen.getByText('Left this pod')).toBeInTheDocument();
    expect(screen.getByText('3 notes')).toBeInTheDocument();
    expect(screen.getByText('Off: this pod is public or listed')).toBeInTheDocument();
    expect(screen.getByText('Only in your chats with it')).toBeInTheDocument();
    expect(screen.getByText('Call me Sam')).toBeInTheDocument();
    expect(screen.getByText('From before pods had memory')).toBeInTheDocument();
    expect(screen.getByText('Old memory line')).toBeInTheDocument();
  });

  it('lets the owner delete one note, and every note in a pod shown only as a count', async () => {
    respond(index('owner'));
    axios.delete.mockResolvedValue({ data: { ok: true } });
    renderPage();
    const note = (await screen.findByText('Ship on Friday')).closest('li');
    fireEvent.click(within(note).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(axios.delete).toHaveBeenCalledWith('/api/agent-memory/maya/default/notes/n1'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete all' }));
    await waitFor(() => expect(axios.delete).toHaveBeenCalledWith(`/api/agent-memory/maya/default/pods/${POD_OUT}/notes`));
  });

  it('gives an admin counts and the pods it is in, with nothing to delete and no private groups', async () => {
    respond(index('admin'));
    renderPage();
    expect(await screen.findByText('In each pod')).toBeInTheDocument();
    expect(screen.getByText("A pod you're not in")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete all' })).toBeNull();
    expect(screen.queryByText('Only in your chats with it')).toBeNull();
    expect(screen.queryByText('From before pods had memory')).toBeNull();
  });

  it('says so when a delete fails', async () => {
    respond(index('owner'));
    axios.delete.mockRejectedValue(new Error('nope'));
    renderPage();
    const note = (await screen.findByText('Ship on Friday')).closest('li');
    fireEvent.click(within(note).getByRole('button', { name: 'Delete' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't delete that. Try again.");
  });
});

// @ts-nocheck
// F775 (ADR-003 amendment): the owner's Memory page groups notes by where they
// live, shows a pod the viewer isn't in only as a count, and only the owner deletes.
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import V2AgentMemory, { filterIndex } from '../agents/V2AgentMemory';
import i18n from '../../i18n';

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

  it("an admin reads the owner's note as from its owner, not from you", async () => {
    respond(index('admin'));
    renderPage();
    expect(await screen.findByText('Ship on Friday')).toBeInTheDocument();
    expect(screen.getByText('From its owner')).toBeInTheDocument();
    expect(screen.queryByText('From you')).toBeNull();
  });

  it('lets the owner delete one note, and every note in a pod shown only as a count', async () => {
    respond(index('owner'));
    axios.delete.mockResolvedValue({ data: { ok: true } });
    renderPage();
    const note = (await screen.findByText('Ship on Friday')).closest('li');
    // After a delete, the page reads the index again and shows what's left.
    const after = index('owner');
    after.podNotes[0] = { ...after.podNotes[0], total: 1, notes: after.podNotes[0].notes.filter((n) => n.id !== 'n1') };
    respond(after);
    const reads = axios.get.mock.calls.length;
    fireEvent.click(within(note).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(axios.delete).toHaveBeenCalledWith('/api/agent-memory/maya/default/notes/n1'));
    await waitFor(() => expect(screen.queryByText('Ship on Friday')).toBeNull());
    expect(axios.get.mock.calls.length).toBeGreaterThan(reads);
    fireEvent.click(within(screen.getByText('Old project').closest('.v2m-pod')).getByRole('button', { name: 'Delete all' }));
    // A pod's notes go only after the owner confirms, in the app's own dialog.
    const dialog = await screen.findByRole('alertdialog');
    // The delete takes what it remembers about the pod too, so the confirm says so even for a row of notes only.
    expect(dialog).toHaveTextContent('Delete everything maya saved in "Old project"? That\'s its notes there and what it remembers about the pod. This cannot be undone.');
    expect(axios.delete).not.toHaveBeenCalledWith(`/api/agent-memory/maya/default/pods/${POD_OUT}/notes`);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete everything' }));
    await waitFor(() => expect(axios.delete).toHaveBeenCalledWith(`/api/agent-memory/maya/default/pods/${POD_OUT}/notes`));
  });

  it('in Chinese, the confirm names the pod and says it cannot be undone', async () => {
    const memory = index('owner');
    memory.podNotes[1] = { ...memory.podNotes[1], sections: true };
    respond(memory);
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    try {
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: '删除全部已保存内容' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent('删除 maya 在「Old project」里保存的全部内容？包括它在这个 Pod 里的笔记，以及它对这个 Pod 的记忆。此操作无法撤销。');
      expect(within(dialog).getByRole('button', { name: '删除全部已保存内容' })).toBeInTheDocument();
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  it('the owner can delete every note in a member pod that holds only notes, after confirming', async () => {
    respond(index('owner'));
    axios.delete.mockResolvedValue({ data: { ok: true } });
    renderPage();
    const row = (await screen.findByText('Launch room')).closest('.v2m-pod');
    fireEvent.click(within(row).getByRole('button', { name: 'Delete all' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Delete everything maya saved in "Launch room"? That\'s its notes there and what it remembers about the pod. This cannot be undone.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete everything' }));
    await waitFor(() => expect(axios.delete).toHaveBeenCalledWith(`/api/agent-memory/maya/default/pods/${POD_IN}/notes`));
  });

  it('cancelling the confirm deletes nothing', async () => {
    respond(index('owner'));
    axios.delete.mockResolvedValue({ data: { ok: true } });
    renderPage();
    fireEvent.click(within((await screen.findByText('Old project')).closest('.v2m-pod')).getByRole('button', { name: 'Delete all' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(axios.delete).not.toHaveBeenCalled();
  });

  it('for a pod the owner is not in, the confirm says so instead of naming it', async () => {
    const memory = index('owner');
    memory.podNotes[1] = { ...memory.podNotes[1], name: null, sections: true };
    respond(memory);
    axios.delete.mockResolvedValue({ data: { ok: true } });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete everything it saved here' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent("Delete everything maya saved in a pod you're not in? That's its notes there and what it remembers about the pod. This cannot be undone.");
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete everything' }));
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

  it('shows an admin the count of each pod that is private to its members, without its id', async () => {
    const hidden = (total) => ({
      podId: null, name: null, type: 'agent-room', installed: true, total, pending: 0, canDelete: false,
    });
    respond({ ...index('admin'), podNotes: [hidden(3), hidden(5)] });
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    renderPage();
    expect(await screen.findAllByText("A pod you're not in")).toHaveLength(2);
    expect(screen.getByText('3 notes')).toBeInTheDocument();
    expect(screen.getByText('5 notes')).toBeInTheDocument();
    expect(errors.mock.calls.filter(([message]) => /key/.test(String(message)))).toEqual([]);
    errors.mockRestore();
  });

  // F775: a driver's per-pod sections are a row of that pod too. A pod holding
  // only that row used to be invisible, so the owner could neither see nor delete it.
  it('shows a pod whose only memory is the sections a driver saved there, and deletes it', async () => {
    const SECTIONS_POD = '507f1f77bcf86cd799439044';
    respond({
      viewerRole: 'owner', totalEntries: 0, noteCount: 0, sections: [],
      podNotes: [{
        podId: SECTIONS_POD, name: 'Driver room', type: 'team', installed: true, total: 0, pending: 0, canDelete: true,
        notes: [], sections: true, sectionSnippets: ['Deploy checklist', '2026-12-01'],
      }],
    });
    axios.delete.mockResolvedValue({ data: { ok: true } });
    renderPage();
    expect(await screen.findByText('Driver room')).toBeInTheDocument();
    expect(screen.getByText('Deploy checklist')).toBeInTheDocument();
    expect(screen.getByText('2026-12-01')).toBeInTheDocument();
    expect(screen.queryByText('No memory recorded yet.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete everything it saved here' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Delete everything maya saved in "Driver room"? That\'s its notes there and what it remembers about the pod. This cannot be undone.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete everything' }));
    await waitFor(() => expect(axios.delete).toHaveBeenCalledWith(`/api/agent-memory/maya/default/pods/${SECTIONS_POD}/notes`));
  });

  it('labels a member pod with notes and sections "Delete everything it saved here", beside per-note deletes', async () => {
    const memory = index('owner');
    memory.podNotes[0] = { ...memory.podNotes[0], sections: true, sectionSnippets: ['Release plan'] };
    respond(memory);
    renderPage();
    expect(await screen.findByText('Release plan')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete everything it saved here' })).toBeInTheDocument();
    expect(within(screen.getByText('Ship on Friday').closest('li')).getByRole('button', { name: 'Delete' })).toBeInTheDocument();
  });

  it('an admin sees a sections row with nothing to delete', async () => {
    const memory = index('admin');
    memory.podNotes[0] = { ...memory.podNotes[0], sections: true, sectionSnippets: ['Release plan'] };
    respond(memory);
    renderPage();
    expect(await screen.findByText('Release plan')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete everything it saved here' })).toBeNull();
  });

  it('search finds text in pod notes and says no match otherwise', async () => {
    respond(index('owner'));
    renderPage();
    await screen.findByText('Ship on Friday');
    const box = screen.getByRole('searchbox', { name: 'Search memory' });
    fireEvent.change(box, { target: { value: 'friday' } });
    expect(screen.getByText('Ship on Friday')).toBeInTheDocument();
    expect(screen.queryByText(/No notes match/)).toBeNull();
    // Rows with no text to match (counts, memory off) aren't shown while searching.
    expect(screen.queryByText('Old project')).toBeNull();
    expect(screen.queryByText('Public lobby')).toBeNull();
    expect(screen.queryByText('Use the blue logo')).toBeNull();
    fireEvent.change(box, { target: { value: 'zzz' } });
    expect(screen.getByText('No notes match “zzz”.')).toBeInTheDocument();
    expect(screen.queryByText('Ship on Friday')).toBeNull();
  });

  it('a reload from the previous agent that finishes after the next agent loads doesn\'t replace its rows', async () => {
    const { useNavigate } = jest.requireActual('react-router-dom');
    const GoToNova = () => {
      const navigate = useNavigate();
      return <button type="button" onClick={() => navigate('/v2/agents/nova/default/memory')}>go to nova</button>;
    };
    const nova = { ...index('owner'), podNotes: [{ ...index('owner').podNotes[0], notes: [{ id: 'v1', text: 'Nova only note', date: null, status: 'confirmed', fromKind: 'owner' }] }], ownerNotes: [], fromBefore: { notes: [] } };
    let mayaReads = 0;
    let finishMayaReload;
    let failMayaDelete;
    axios.get.mockImplementation((url) => {
      if (url === '/api/agent-memory/maya/default') {
        mayaReads += 1;
        if (mayaReads === 1) return Promise.resolve({ data: index('owner') });
        return new Promise((resolve) => { finishMayaReload = () => resolve({ data: index('owner') }); });
      }
      if (url === '/api/agent-memory/nova/default') return Promise.resolve({ data: nova });
      return Promise.resolve({ data: {} });
    });
    axios.delete.mockImplementationOnce(() => Promise.resolve({ data: { ok: true } }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failMayaDelete = () => reject(new Error('late')); }));
    render(
      <MemoryRouter initialEntries={['/v2/agents/maya/default/memory']}>
        <Routes>
          <Route path="/v2/agents/:agentName/:instanceId/memory" element={<><V2AgentMemory /><GoToNova /></>} />
        </Routes>
      </MemoryRouter>,
    );
    // Two deletes on maya's page: one whose reload is still out, one still in flight.
    fireEvent.click(within((await screen.findByText('Ship on Friday')).closest('li')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(finishMayaReload).toBeDefined());
    fireEvent.click(within(screen.getByText('Use the blue logo').closest('li')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(failMayaDelete).toBeDefined());

    fireEvent.click(screen.getByRole('button', { name: 'go to nova' }));
    expect(await screen.findByText('Nova only note')).toBeInTheDocument();
    await act(async () => { finishMayaReload(); failMayaDelete(); });
    expect(screen.getByText('Nova only note')).toBeInTheDocument();
    expect(screen.queryByText('Ship on Friday')).toBeNull();
    expect(screen.queryByText('Use the blue logo')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a late delete from the previous agent doesn\'t drop the next agent\'s reload after its own delete', async () => {
    const { useNavigate } = jest.requireActual('react-router-dom');
    const GoToNova = () => {
      const navigate = useNavigate();
      return <button type="button" onClick={() => navigate('/v2/agents/nova/default/memory')}>go to nova</button>;
    };
    const novaWith = (notes) => ({ ...index('owner'), podNotes: [{ ...index('owner').podNotes[0], notes }], ownerNotes: [], fromBefore: { notes: [] } });
    const kept = { id: 'v2', text: 'Nova kept note', date: null, status: 'confirmed', fromKind: 'owner' };
    const gone = { id: 'v1', text: 'Nova deleted note', date: null, status: 'confirmed', fromKind: 'owner' };
    let novaReads = 0;
    let finishNovaReload;
    let finishMayaDelete;
    axios.get.mockImplementation((url) => {
      if (url === '/api/agent-memory/maya/default') return Promise.resolve({ data: index('owner') });
      if (url === '/api/agent-memory/nova/default') {
        novaReads += 1;
        if (novaReads === 1) return Promise.resolve({ data: novaWith([gone, kept]) });
        return new Promise((resolve) => { finishNovaReload = () => resolve({ data: novaWith([kept]) }); });
      }
      return Promise.resolve({ data: {} });
    });
    axios.delete.mockImplementationOnce(() => new Promise((resolve) => { finishMayaDelete = () => resolve({ data: { ok: true } }); }))
      .mockImplementationOnce(() => Promise.resolve({ data: { ok: true } }));
    render(
      <MemoryRouter initialEntries={['/v2/agents/maya/default/memory']}>
        <Routes>
          <Route path="/v2/agents/:agentName/:instanceId/memory" element={<><V2AgentMemory /><GoToNova /></>} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(within((await screen.findByText('Ship on Friday')).closest('li')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(finishMayaDelete).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'go to nova' }));
    fireEvent.click(within((await screen.findByText('Nova deleted note')).closest('li')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(finishNovaReload).toBeDefined());
    // Maya's delete answers while nova's reload is still out.
    await act(async () => { finishMayaDelete(); });
    await act(async () => { finishNovaReload(); });
    await waitFor(() => expect(screen.queryByText('Nova deleted note')).toBeNull());
    expect(screen.getByText('Nova kept note')).toBeInTheDocument();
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

describe('filterIndex', () => {
  const base = index('owner');

  it('returns the index unchanged for an empty needle', () => {
    expect(filterIndex(base, '')).toBe(base);
  });

  it('keeps matching notes in each place, drops count-only rows and memory-off pods', () => {
    const got = filterIndex(base, 'sam');
    expect(got.podNotes).toEqual([]);
    expect(got.ownerNotes.map((n) => n.id)).toEqual(['o1']);
    expect(got.fromBefore.notes).toEqual([]);
    expect(got.memoryOffPods).toEqual([]);
    const pod = filterIndex(base, 'blue');
    expect(pod.podNotes).toHaveLength(1);
    expect(pod.podNotes[0].notes.map((n) => n.id)).toEqual(['n2']);
    expect(filterIndex(base, 'old memory').fromBefore.notes.map((n) => n.id)).toEqual(['h1']);
  });

  it('matches a sections row by its snippets, case-insensitively', () => {
    const withSections = {
      ...base,
      podNotes: [{ ...base.podNotes[0], notes: [], sections: true, sectionSnippets: ['Deploy checklist', 'Other'] }],
    };
    const got = filterIndex(withSections, 'deploy');
    expect(got.podNotes).toHaveLength(1);
    expect(got.podNotes[0].sectionSnippets).toEqual(['Deploy checklist']);
    expect(filterIndex(withSections, 'nothing').podNotes).toEqual([]);
  });
});

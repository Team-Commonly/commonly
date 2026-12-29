// @ts-nocheck
import { act, renderHook, waitFor } from '@testing-library/react';
import { useV2PodDetail } from '../hooks/useV2PodDetail';

const mockApi = { get: jest.fn(), post: jest.fn() };
let mockConnected = true;
const mockSocket = { on: jest.fn(), off: jest.fn() };
const mockJoinPod = jest.fn();
const mockLeavePod = jest.fn();

jest.mock('../hooks/useV2Api', () => ({ useV2Api: () => mockApi }));
jest.mock('../../context/SocketContext', () => ({
  useSocket: () => ({
    socket: mockSocket, connected: mockConnected, joinPod: mockJoinPod, leavePod: mockLeavePod,
  }),
}));
jest.mock('../../context/AuthContext', () => ({ useAuth: () => ({ currentUser: { _id: 'ana' } }) }));

const LIST = '/api/messages/pod-1?limit=50';
const at = (minute) => new Date(Date.UTC(2026, 11, 29, 10, minute)).toISOString();
const message = (id, minute, extra = {}) => ({
  id, pod_id: 'pod-1', user_id: 'ana', content: `words of ${id}`, message_type: 'text', created_at: at(minute), ...extra,
});
const placeholder = (id, minute, extra = {}) => message(id, minute, {
  content: 'This message was deleted.',
  message_type: 'system',
  payload: { kind: 'system-action', action: 'message-deleted' },
  ...extra,
});
const isPlaceholder = (row) => row?.payload?.action === 'message-deleted';

let pages;
const serve = (first, older = {}) => { pages = { [LIST]: [first], ...older }; };
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const emit = (event, body) => act(() => {
  mockSocket.on.mock.calls.filter(([name]) => name === event).at(-1)[1](body);
});
const open = async () => {
  const view = renderHook(({ podId }) => useV2PodDetail(podId), { initialProps: { podId: 'pod-1' } });
  await waitFor(() => expect(view.result.current.initialLoadComplete).toBe(true));
  return view;
};
const reconnect = async (view) => {
  act(() => { mockConnected = false; view.rerender({ podId: 'pod-1' }); });
  await act(async () => { mockConnected = true; view.rerender({ podId: 'pod-1' }); });
};
const ids = (view) => view.result.current.messages.map((row) => row.id);
const row = (view, id) => view.result.current.messages.find((entry) => entry.id === id);
const shown = (view) => JSON.stringify(view.result.current.messages);

beforeEach(() => {
  jest.clearAllMocks();
  mockConnected = true;
  mockApi.get.mockImplementation((url) => {
    if (url.includes('/agents')) return Promise.resolve({ agents: [] });
    if (!url.startsWith('/api/messages/')) return Promise.resolve({ _id: 'pod-1', name: 'Pod', members: [] });
    const key = Object.keys(pages).find((prefix) => url === prefix || (prefix !== LIST && url.startsWith(prefix)));
    const answers = pages[key];
    return Promise.resolve(answers.length > 1 ? answers.shift() : answers[0]);
  });
});

describe('messageDeleted', () => {
  it('takes the row away for everyone looking at the pod', async () => {
    serve([message('1', 1), message('2', 2)]);
    const view = await open();
    emit('messageDeleted', { podId: 'pod-1', messageId: '1', message: null });
    expect(ids(view)).toEqual(['2']);
    expect(view.result.current.deletionOf('1')).toBe('removed');
  });

  it('ignores another pod', async () => {
    serve([message('1', 1)]);
    const view = await open();
    emit('messageDeleted', { podId: 'pod-2', messageId: '1', message: null });
    expect(ids(view)).toEqual(['1']);
  });

  it('puts the placeholder where the message was and keeps its replies', async () => {
    serve([message('1', 1), message('2', 2, { thread_root_id: 1 }), message('3', 3)]);
    const view = await open();
    emit('messageDeleted', { podId: 'pod-1', messageId: '1', message: placeholder('1', 1) });
    expect(ids(view)).toEqual(['1', '2', '3']);
    expect(isPlaceholder(row(view, '1'))).toBe(true);
    expect(shown(view)).not.toContain('words of 1');
    expect(view.result.current.deletionOf('1')).toBe('placeholder');
  });

  it('takes the words out of the quotes of it, in both shapes, and leaves other rows alone', async () => {
    serve([
      message('1', 1),
      message('2', 2, { replyTo: { id: '1', content: 'words of 1', username: 'ana' } }),
      message('3', 3, { reply_msg_id: '1', reply_content: 'words of 1', reply_username: 'ana' }),
      message('4', 4, { replyTo: { id: '2', content: 'words of 2', username: 'ana' } }),
    ]);
    const view = await open();
    const untouched = row(view, '4');
    emit('messageDeleted', { podId: 'pod-1', messageId: '1', message: placeholder('1', 1) });
    expect(row(view, '2').replyTo).toMatchObject({ id: '1', deleted: true, username: '' });
    expect(row(view, '3').replyTo).toMatchObject({ id: '1', deleted: true });
    expect(shown(view)).not.toContain('words of 1');
    expect(row(view, '4')).toBe(untouched);
  });

  it('does not add a placeholder from further back than the loaded history', async () => {
    serve(Array.from({ length: 50 }, (_, i) => message(`n${i}`, 5 + i)));
    const view = await open();
    emit('messageDeleted', { podId: 'pod-1', messageId: 'old', message: placeholder('old', 1) });
    expect(ids(view)).toHaveLength(50);
    expect(ids(view)[0]).toBe('n0');
  });

  it('stops listening with the other events', async () => {
    serve([]);
    const view = await open();
    view.unmount();
    expect(mockSocket.off.mock.calls.map(([name]) => name)).toContain('messageDeleted');
  });
});

describe('nothing brings a deleted message back', () => {
  it('not a late newMessage, messageUpdated, messageReaction or messageCardUpdated', async () => {
    serve([message('1', 1), message('2', 2, { thread_root_id: 1 })]);
    const view = await open();
    emit('messageDeleted', { podId: 'pod-1', messageId: '1', message: placeholder('1', 1) });
    const settled = row(view, '1');
    emit('newMessage', message('1', 1));
    emit('messageUpdated', { podId: 'pod-1', messageId: '1', content: 'words of 1' });
    emit('messageReaction', { podId: 'pod-1', messageId: '1', reactions: [{ emoji: 'x', count: 1, mine: false }] });
    emit('messageCardUpdated', { podId: 'pod-1', messageId: '1', payload: { kind: 'approval-card' } });
    expect(row(view, '1')).toBe(settled);

    emit('messageDeleted', { podId: 'pod-1', messageId: '2', message: null });
    emit('newMessage', message('2', 2));
    expect(ids(view)).toEqual(['1']);
  });

  it('not the quote on a reply that arrives late', async () => {
    serve([message('1', 1)]);
    const view = await open();
    emit('messageDeleted', { podId: 'pod-1', messageId: '1', message: null });
    emit('newMessage', message('2', 2, { replyTo: { id: '1', content: 'words of 1', username: 'ana' } }));
    expect(row(view, '2').replyTo.deleted).toBe(true);
    expect(shown(view)).not.toContain('words of 1');
  });

  it('not the first page, answered before the deletion', async () => {
    const first = deferred();
    serve(first.promise);
    const view = renderHook(() => useV2PodDetail('pod-1'));
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith(LIST, expect.anything()));
    emit('messageDeleted', { podId: 'pod-1', messageId: '1', message: null });
    await act(async () => { first.resolve([message('1', 1), message('2', 2)]); await first.promise; });
    await waitFor(() => expect(ids(view)).toEqual(['2']));
  });

  it.each([
    ['an older page', (view) => view.result.current.loadOlder()],
    ['the search for a quoted message', (view) => view.result.current.searchOlderForMessage('gone-target')],
  ])('not %s answered before the deletion', async (_name, page) => {
    const late = deferred();
    serve(Array.from({ length: 50 }, (_, i) => message(`n${i}`, 5 + i)), { [`${LIST}&before=`]: [late.promise] });
    const view = await open();
    let done;
    act(() => { done = page(view); });
    emit('messageDeleted', { podId: 'pod-1', messageId: 'old', message: null });
    await act(async () => { late.resolve([message('older', 1), message('old', 2)]); await done; });
    expect(ids(view)).toContain('older');
    expect(ids(view)).not.toContain('old');
  });

  it('forgets nothing on refresh, and everything on another pod', async () => {
    serve([message('1', 1), message('2', 2)]);
    const view = await open();
    emit('messageDeleted', { podId: 'pod-1', messageId: '1', message: null });
    await act(async () => { await view.result.current.refresh(); });
    expect(ids(view)).toEqual(['2']);
    pages['/api/messages/pod-2'] = [[]];
    await act(async () => { view.rerender({ podId: 'pod-2' }); });
    expect(view.result.current.deletionOf('1')).toBeUndefined();
  });
});

describe('a deletion missed while disconnected', () => {
  it('drops a held row the catch-up page no longer has', async () => {
    serve([message('1', 1), message('2', 2), message('3', 3)]);
    const view = await open();
    pages[LIST] = [[message('1', 1), message('3', 3)]];
    await reconnect(view);
    await waitFor(() => expect(ids(view)).toEqual(['1', '3']));
    expect(view.result.current.deletionOf('2')).toBe('removed');
  });

  it('keeps rows older than a full page, and a row that arrived while it was asked for', async () => {
    const recent = Array.from({ length: 50 }, (_, i) => message(`n${i}`, 5 + i));
    serve(recent, { [`${LIST}&before=`]: [[message('old', 1)]] });
    const view = await open();
    await act(async () => { await view.result.current.loadOlder(); });
    const catchUp = deferred();
    pages[LIST] = [catchUp.promise];
    await reconnect(view);
    emit('newMessage', message('live', 58));
    // n10 was deleted; the page reaches one row further back to fill up.
    await act(async () => {
      catchUp.resolve([message('n-1', 4), ...recent.filter((entry) => entry.id !== 'n10')]);
      await catchUp.promise;
    });
    expect(ids(view)).not.toContain('n10');
    expect(ids(view)).toEqual(expect.arrayContaining(['old', 'n0', 'live']));
  });

  it('keeps everything when the answer is not a list', async () => {
    serve([message('1', 1)]);
    const view = await open();
    pages[LIST] = [{ msg: 'proxy page' }];
    await reconnect(view);
    expect(ids(view)).toEqual(['1']);
  });

  it('replaces a held row whole with the placeholder the page brings', async () => {
    serve([message('1', 1, { reactions: [{ emoji: 'x', count: 1, mine: false }], summary: 'words of 1' }), message('2', 2, { thread_root_id: 1 })]);
    const view = await open();
    pages[LIST] = [[placeholder('1', 1), message('2', 2, { thread_root_id: 1 })]];
    await reconnect(view);
    await waitFor(() => expect(isPlaceholder(row(view, '1'))).toBe(true));
    expect(row(view, '1').reactions).toBeUndefined();
    expect(shown(view)).not.toContain('words of 1');
  });

  it('learns it from a reply whose quote says so, for a row further back than the page', async () => {
    const recent = Array.from({ length: 50 }, (_, i) => message(`n${i}`, 5 + i));
    const quote = { id: 'old', content: 'words of old', username: 'ana' };
    recent[3] = message('n3', 8, { replyTo: quote });
    serve(recent, { [`${LIST}&before=`]: [[message('old', 1)]] });
    const view = await open();
    await act(async () => { await view.result.current.loadOlder(); });
    pages[LIST] = [recent.map((entry) => (entry.id === 'n3'
      ? message('n3', 8, { replyTo: { ...quote, content: 'This message was deleted.', deleted: true } }) : entry))];
    await reconnect(view);
    await waitFor(() => expect(isPlaceholder(row(view, 'old'))).toBe(true));
    expect(shown(view)).not.toContain('words of old');
  });
});

describe('the person deletes their own while the socket is down', () => {
  it('removes a message nobody answered', async () => {
    serve([message('1', 1), message('2', 2)]);
    const view = await open();
    act(() => { view.result.current.dropDeletedMessage('1'); });
    expect(ids(view)).toEqual(['2']);
  });

  it.each([
    ['a thread reply', { thread_root_id: 1 }],
    ['a quote', { replyTo: { id: '1', content: 'words of 1', username: 'ana' } }],
  ])('leaves a placeholder under %s', async (_name, link) => {
    serve([message('1', 1), message('2', 2, link)]);
    const view = await open();
    act(() => { view.result.current.dropDeletedMessage('1'); });
    expect(isPlaceholder(row(view, '1'))).toBe(true);
    expect(row(view, '1').created_at).toBe(at(1));
    expect(shown(view)).not.toContain('words of 1');
  });

  it('puts the row the server answered with in its place, under a reply this tab never loaded', async () => {
    serve([message('1', 1), message('2', 2), message('3', 3)]);
    const view = await open();
    act(() => { view.result.current.dropDeletedMessage('2', placeholder('2', 2)); });
    expect(ids(view)).toEqual(['1', '2', '3']);
    expect(isPlaceholder(row(view, '2'))).toBe(true);
    expect(shown(view)).not.toContain('words of 2');
  });

  it('lets the server have the last word, whichever comes first', async () => {
    serve([message('1', 1), message('2', 2), message('3', 3)]);
    const view = await open();
    // A reply this tab hasn't loaded keeps the row standing.
    act(() => { view.result.current.dropDeletedMessage('2'); });
    emit('messageDeleted', { podId: 'pod-1', messageId: '2', message: placeholder('2', 2) });
    expect(ids(view)).toEqual(['1', '2', '3']);
    emit('messageDeleted', { podId: 'pod-1', messageId: '3', message: placeholder('3', 3) });
    act(() => { view.result.current.dropDeletedMessage('3'); });
    expect(isPlaceholder(row(view, '3'))).toBe(true);
  });
});

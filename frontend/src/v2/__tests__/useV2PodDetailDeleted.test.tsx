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
  mockApi.post.mockReset().mockResolvedValue({ deleted: [] });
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

  // A message copied from MongoDB answers to its old id, while quotes and
  // threads name it by its Postgres one.
  describe('a message copied from MongoDB', () => {
    const OLD = '6a1f00000000000000000001';
    const quote = { id: '40', content: `words of ${OLD}`, username: 'ana' };
    const rows = () => [message(OLD, 1, { pgId: '40' }), message('41', 2, { pgId: '41', replyTo: quote })];

    it('loses its words in the quotes of it too', async () => {
      serve(rows());
      const view = await open();
      emit('messageDeleted', { podId: 'pod-1', messageId: OLD, message: placeholder(OLD, 1, { pgId: '40' }) });
      expect(ids(view)).toEqual([OLD, '41']);
      expect(row(view, '41').replyTo.deleted).toBe(true);
      expect(shown(view)).not.toContain(`words of ${OLD}`);
    });

    it('loses its words when only a quote of it brings the news', async () => {
      serve(rows());
      const view = await open();
      pages[LIST] = [[message('41', 2, {
        pgId: '41', replyTo: { ...quote, content: 'This message was deleted.', deleted: true },
      })]];
      await reconnect(view);
      await waitFor(() => expect(isPlaceholder(row(view, OLD))).toBe(true));
      expect(shown(view)).not.toContain(`words of ${OLD}`);
      expect(view.result.current.deletionOf(OLD)).toBe('placeholder');
    });

    it.each([
      ['a quote', { replyTo: quote }],
      ['a thread reply', { thread_root_id: 40 }],
    ])('leaves a placeholder under %s when its author deletes it with the socket down', async (_name, link) => {
      serve([message(OLD, 1, { pgId: '40' }), message('41', 2, link)]);
      const view = await open();
      act(() => { view.result.current.dropDeletedMessage(OLD); });
      expect(isPlaceholder(row(view, OLD))).toBe(true);
      expect(shown(view)).not.toContain(`words of ${OLD}`);
    });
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
  const ASK = '/api/messages/pod-1/deleted';
  const asked = () => mockApi.post.mock.calls.filter(([url]) => url === ASK).map(([, body]) => body.ids);
  const answerWith = (...deleted) => mockApi.post.mockResolvedValue({ deleted });
  const many = (count, from = 0, name = 'n') => Array.from({ length: count }, (_, i) => message(`${name}${i}`, from + i));
  const failed = (status) => Object.assign(new Error('failed'), { response: { status } });

  it('drops one of the 10 oldest rows when 10 newer ones arrived', async () => {
    const held = many(50);
    serve(held);
    const view = await open();
    pages[LIST] = [[...held.slice(10), ...many(10, 50, 'new')]];
    answerWith({ messageId: 'n3', message: null });
    await reconnect(view);
    await waitFor(() => expect(ids(view)).toContain('new9'));
    expect(asked()).toEqual([held.map((entry) => entry.id)]);
    expect(ids(view)).not.toContain('n3');
    expect(ids(view)).toHaveLength(59);
    expect(view.result.current.deletionOf('n3')).toBe('removed');
  });

  it('drops a row when the page holds none of the held ones', async () => {
    serve(many(5));
    const view = await open();
    pages[LIST] = [many(50, 15, 'new')];
    answerWith({ messageId: 'n4', message: null });
    await reconnect(view);
    await waitFor(() => expect(ids(view)).toContain('new49'));
    expect(ids(view).slice(0, 4)).toEqual(['n0', 'n1', 'n2', 'n3']);
    expect(ids(view)).not.toContain('n4');
  });

  it("puts the server's row where a message with replies was", async () => {
    serve([message('1', 1), message('2', 2, { replyTo: { id: '1', content: 'words of 1', username: 'ana' } })]);
    const view = await open();
    answerWith({ messageId: '1', message: placeholder('1', 1, { user_id: 'from-the-server' }) });
    await reconnect(view);
    await waitFor(() => expect(isPlaceholder(row(view, '1'))).toBe(true));
    expect(row(view, '1').user_id).toBe('from-the-server');
    expect(shown(view)).not.toContain('words of 1');
  });

  it('removes nothing and shows no error on a server without the route', async () => {
    serve([message('1', 1), message('2', 2)]);
    const view = await open();
    mockApi.post.mockRejectedValue(failed(404));
    pages[LIST] = [[message('2', 2), message('3', 3)]];
    await reconnect(view);
    await waitFor(() => expect(ids(view)).toEqual(['1', '2', '3']));
    expect(view.result.current.error).toBeNull();
  });

  it('says so when the question fails, and the next reconnect clears it', async () => {
    serve([message('1', 1), message('2', 2)]);
    const view = await open();
    mockApi.post.mockRejectedValue(failed(503));
    pages[LIST] = [[message('1', 1), message('2', 2), message('3', 3)]];
    await reconnect(view);
    await waitFor(() => expect(view.result.current.error).toBeTruthy());
    expect(ids(view)).toEqual(['1', '2', '3']);
    answerWith({ messageId: '1', message: null });
    await reconnect(view);
    await waitFor(() => expect(view.result.current.error).toBeNull());
    expect(ids(view)).toEqual(['2', '3']);
  });

  it('asks about 501 held rows in two calls, and hears both answers', async () => {
    const held = many(501);
    serve(held);
    const view = await open();
    mockApi.post.mockImplementation((_url, { ids: some }) => Promise.resolve({
      deleted: some.filter((id) => ['n0', 'n500'].includes(id)).map((messageId) => ({ messageId, message: null })),
    }));
    await reconnect(view);
    await waitFor(() => expect(ids(view)).toHaveLength(499));
    expect(asked().map((some) => some.length)).toEqual([500, 1]);
    expect(ids(view)).not.toEqual(expect.arrayContaining(['n0']));
    expect(ids(view)).not.toEqual(expect.arrayContaining(['n500']));
  });

  it('asks once about each quoted message too, and takes its words out of the quotes', async () => {
    const held = many(50, 5);
    const far = { id: '900', content: 'words of 900', username: 'ana' };
    held[3].replyTo = far;
    held[4].replyTo = far;
    held[5].replyTo = { id: 'n0', content: 'words of n0', username: 'ana' };
    serve(held);
    const view = await open();
    pages[LIST] = [many(50, 60, 'new')];
    answerWith({ messageId: '900', message: placeholder('900', 1) });
    await reconnect(view);
    await waitFor(() => expect(row(view, 'n3').replyTo.deleted).toBe(true));
    expect(asked()).toHaveLength(1);
    expect([...asked()[0]].sort()).toEqual([...many(50).map((entry) => entry.id), '900'].sort());
    expect(shown(view)).not.toContain('words of 900');
    expect(row(view, 'n5').replyTo.content).toBe('words of n0');
    // The message itself is further back than what is loaded.
    expect(ids(view)).not.toContain('900');
  });

  it.each([
    ['an older page', (view) => view.result.current.loadOlder()],
    ['the search for a quoted message', (view) => view.result.current.searchOlderForMessage('gone-target')],
  ])('does not show it from %s asked for before and answered after', async (_name, page) => {
    const late = deferred();
    const older = `${LIST}&before=`;
    serve(many(50, 5), { [older]: [late.promise, [message('older', 1)]] });
    const view = await open();
    let done;
    act(() => { done = page(view); });
    await reconnect(view);
    await act(async () => { late.resolve([message('older', 1), message('old', 2)]); await done; });
    expect(ids(view)).toContain('older');
    expect(ids(view)).not.toContain('old');
    expect(mockApi.get.mock.calls.filter(([url]) => url.startsWith(older))).toHaveLength(2);
  });

  it('does not show it from a first page asked for before and answered after', async () => {
    const late = deferred();
    serve(null);
    pages[LIST] = [late.promise, [message('kept', 2)], [message('kept', 2)]];
    const reads = () => mockApi.get.mock.calls.filter(([url]) => url === LIST).length;
    const view = renderHook(({ podId }) => useV2PodDetail(podId), { initialProps: { podId: 'pod-1' } });
    await waitFor(() => expect(reads()).toBe(1));
    await reconnect(view);
    await act(async () => { late.resolve([message('gone', 1), message('kept', 2)]); });
    await waitFor(() => expect(view.result.current.initialLoadComplete).toBe(true));
    expect(ids(view)).toEqual(['kept']);
    expect(reads()).toBe(3);
  });

  it('changes nothing when the answer comes after switching pods', async () => {
    serve([message('1', 1)], { '/api/messages/pod-2': [[message('1', 1, { pod_id: 'pod-2' })]] });
    const view = await open();
    const late = deferred();
    mockApi.post.mockReturnValue(late.promise);
    await reconnect(view);
    await act(async () => { view.rerender({ podId: 'pod-2' }); });
    await waitFor(() => expect(ids(view)).toEqual(['1']));
    await act(async () => { late.resolve({ deleted: [{ messageId: '1', message: null }] }); await late.promise; });
    expect(ids(view)).toEqual(['1']);
    expect(view.result.current.deletionOf('1')).toBeUndefined();
  });

  it('changes nothing when the answer is from an older catch-up', async () => {
    serve([message('1', 1), message('2', 2)]);
    const view = await open();
    const late = deferred();
    mockApi.post.mockReturnValueOnce(late.promise).mockResolvedValueOnce({ deleted: [] });
    await reconnect(view);
    await reconnect(view);
    await act(async () => { late.resolve({ deleted: [{ messageId: '1', message: null }] }); await late.promise; });
    expect(asked()).toHaveLength(2);
    expect(ids(view)).toEqual(['1', '2']);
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

describe('checking one message', () => {
  const check = (view, id) => act(async () => { view.outcome = await view.result.current.checkDeleted(id).catch(() => 'failed'); });

  it("puts the server's row in the place of one already deleted", async () => {
    serve([message('1', 1), message('2', 2)]);
    const view = await open();
    mockApi.post.mockResolvedValue({ deleted: [{ messageId: '1', message: placeholder('1', 1) }] });
    await check(view, '1');
    expect(mockApi.post).toHaveBeenCalledWith('/api/messages/pod-1/deleted', { ids: ['1'] }, expect.anything());
    expect(view.outcome).toBe(true);
    expect(isPlaceholder(row(view, '1'))).toBe(true);
  });

  it('leaves it alone when it is not listed, or the question fails', async () => {
    serve([message('1', 1)]);
    const view = await open();
    await check(view, '1');
    expect(view.outcome).toBe(false);
    mockApi.post.mockRejectedValue(new Error('failed'));
    await check(view, '1');
    expect(view.outcome).toBe('failed');
    expect(ids(view)).toEqual(['1']);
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

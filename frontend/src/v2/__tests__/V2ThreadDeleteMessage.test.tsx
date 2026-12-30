// @ts-nocheck
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2Thread from '../components/V2Thread';
import { AuthContext } from '../../context/AuthContext';
import i18n from '../../i18n';
import { setupFocusManagement } from '../../utils/focusUtils';

jest.mock('../../context/SocketContext', () => ({ useSocket: () => ({ socket: null, connected: false }) }));
beforeAll(() => { Element.prototype.scrollIntoView = jest.fn(); });

let mockDeletion;
let mockDelete;
let mockCheck;
const mockApi = {
  get: jest.fn((url) => (url.endsWith('/deletion') ? mockDeletion(url) : Promise.resolve({ podId: 'p1', threads: [] }))),
  post: jest.fn(() => Promise.resolve({})),
  put: jest.fn(() => Promise.resolve({})),
  patch: jest.fn(() => Promise.resolve({})),
  del: jest.fn((url) => mockDelete(url)),
};
jest.mock('../hooks/useV2Api', () => ({ useV2Api: () => mockApi }));

const me = { _id: 'ana', username: 'ana' };
const authValue = { currentUser: me, user: me, token: 't', loading: false, isAuthenticated: true, error: null };
const FAILED = "Couldn't delete this message. Try again.";
const BODY = "This can't be undone. Agents that have already read it may still know what it said.";

const rows = () => [
  { id: '1', user_id: 'ben', content: 'from ben', user: { username: 'ben', isBot: false } },
  { id: '2', user_id: 'ana', content: 'mine', user: { username: 'ana', isBot: false } },
  { id: '3', user_id: 'ben', content: 'after it', user: { username: 'ben', isBot: false } },
].map((row, i) => ({
  pod_id: 'p1', message_type: 'text', created_at: `2026-12-29T10:0${i}:00Z`, reactions: [], ...row,
}));

// What the store does for this component: the row goes and stays known as gone.
const Harness = ({ podId = 'p1', start = rows(), onDrop = () => {} }) => {
  const [messages, setMessages] = React.useState(start);
  const gone = React.useRef(new Set());
  const dropDeletedMessage = React.useCallback((id, left) => {
    onDrop(id, left);
    gone.current.add(id);
    setMessages((held) => held.filter((row) => row.id !== id));
  }, [onDrop]);
  const checkDeleted = React.useCallback(async (id) => {
    const deleted = await mockCheck(id);
    if (deleted) dropDeletedMessage(id);
    return deleted;
  }, [dropDeletedMessage]);
  const deletionOf = React.useCallback((id) => (gone.current.has(id) ? 'removed' : undefined), []);
  const pod = React.useMemo(() => ({ _id: podId, name: 'Pod', type: 'chat' }), [podId]);
  const [members] = React.useState([{ _id: 'ana', username: 'ana', isBot: false }]);
  const [agents] = React.useState([]);
  return (
    <V2Thread detail={{
      pod, members, agents, messages, dropDeletedMessage, checkDeleted, deletionOf,
      sendMessage: jest.fn(), loading: false, error: null, sendError: null, hasMore: false, loadingOlder: false,
      loadOlder: jest.fn(), refresh: jest.fn(),
    }} />
  );
};
const tree = (props) => (
  <AuthContext.Provider value={authValue}>
    <MemoryRouter initialEntries={['/v2/pods/p1']}><Harness {...props} /></MemoryRouter>
  </AuthContext.Provider>
);
const rowNode = (id) => document.getElementById(`message-${id}`);
const pick = async (id = '2') => {
  const row = within(rowNode(id));
  fireEvent.click(row.getByRole('button', { name: /^(More|更多)$/ }));
  await act(async () => { fireEvent.click(row.getByRole('menuitem', { name: /Delete message|删除消息/ })); });
};
const dialog = () => screen.findByRole('alertdialog');
const confirm = async () => {
  const box = await dialog();
  await act(async () => { fireEvent.click(within(box).getByRole('button', { name: 'Delete' })); });
};
const httpError = (status) => Object.assign(new Error('http'), { response: { status } });

beforeEach(() => {
  mockApi.get.mockClear();
  mockApi.del.mockClear();
  mockDeletion = () => Promise.resolve({ files: [] });
  mockDelete = () => Promise.resolve({ msg: 'ok', files: [] });
  mockCheck = jest.fn(() => Promise.resolve(true));
});
afterEach(async () => { await i18n.changeLanguage('en'); });

describe('what the dialog says', () => {
  const goes = (name) => ({ name, stays: null });
  const used = (name) => ({ name, stays: 'used' });
  const unknown = (name) => ({ name, stays: 'unknown' });
  const earlier = (name) => ({ name, stays: 'earlier' });
  test.each([
    ['no file', [], []],
    ['one file', [goes('plan.pdf')], ['Its file, plan.pdf, will be deleted too.']],
    ['several files', [goes('a.png'), goes('b.png')], ['Its 2 files will be deleted too.']],
    ['a file in use', [used('plan.pdf')], ["Its file, plan.pdf, stays in the pod because it's used somewhere else."]],
    ['several in use', [used('a.png'), used('b.png')], ["2 of its files stay in the pod because they're used somewhere else."]],
    ['a file it could not check', [unknown('plan.pdf')], ["plan.pdf stays in the pod because we couldn't check whether it's used somewhere else."]],
    ['files uploaded earlier', [earlier('a.png'), earlier('b.png')], [
      'a.png stays in the pod because it was uploaded earlier.',
      'b.png stays in the pod because it was uploaded earlier.',
    ]],
    ['a mix', [goes('a.png'), used('b.png'), unknown('c.png'), earlier('d.png')], [
      'Its file, a.png, will be deleted too.',
      "Its file, b.png, stays in the pod because it's used somewhere else.",
      "c.png stays in the pod because we couldn't check whether it's used somewhere else.",
      'd.png stays in the pod because it was uploaded earlier.',
    ]],
  ])('%s', async (_name, files, sentences) => {
    mockDeletion = () => Promise.resolve({ files });
    render(tree());
    await pick();
    const box = await dialog();
    expect(box).toHaveAccessibleName('Delete this message?');
    expect(Array.from(box.querySelectorAll('.v2-confirm__details p')).map((p) => p.textContent)).toEqual([BODY, ...sentences]);
    expect(box).toHaveAccessibleDescription([BODY, ...sentences].join(' '));
  });

  test('in Chinese, a file name keeps its spaces and a count takes none', async () => {
    await i18n.changeLanguage('zh-CN');
    mockDeletion = () => Promise.resolve({ files: [goes('plan.pdf'), used('a.png'), used('b.png')] });
    render(tree());
    await pick();
    const box = await dialog();
    expect(box).toHaveAccessibleName('删除这条消息？');
    expect(box).toHaveTextContent('这条消息中的文件 plan.pdf 也会一并删除。');
    expect(box).toHaveTextContent('这条消息中有2个文件还在其他地方使用，会继续留在 Pod 中。');
  });
});

describe('asking and answering', () => {
  test('Cancel has the first focus, sends nothing and gives focus back', async () => {
    render(tree());
    await pick();
    const cancel = within(await dialog()).getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveFocus();
    await act(async () => { fireEvent.click(cancel); });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(mockApi.del).not.toHaveBeenCalled();
    expect(rowNode('2')).toBeInTheDocument();
    expect(within(rowNode('2')).getByRole('button', { name: 'More' })).toHaveFocus();
  });

  // App.tsx installs it in production, and its Escape listener blurs whatever has focus.
  test("Escape sends nothing and gives focus back, with the app's keyboard handler installed", async () => {
    setupFocusManagement();
    render(tree());
    await pick();
    await dialog();
    await act(async () => { fireEvent.keyDown(document.activeElement, { key: 'Escape' }); });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(mockApi.del).not.toHaveBeenCalled();
    await waitFor(() => expect(within(rowNode('2')).getByRole('button', { name: 'More' })).toHaveFocus());
  });

  test('Delete takes the message out and leaves the reader at the next one', async () => {
    render(tree());
    await pick();
    await confirm();
    expect(mockApi.del).toHaveBeenCalledWith('/api/messages/2');
    expect(rowNode('2')).toBeNull();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => expect(rowNode('3')).toHaveFocus());
  });

  test('the row the server left in its place is handed on', async () => {
    const left = { id: '2', content: 'This message was deleted.', message_type: 'system' };
    mockDelete = () => Promise.resolve({ msg: 'ok', message: left, files: [] });
    const onDrop = jest.fn();
    render(tree({ onDrop }));
    await pick();
    await confirm();
    expect(onDrop).toHaveBeenCalledWith('2', left);
  });

  test('a failed question opens nothing and says so', async () => {
    mockDeletion = () => Promise.reject(httpError(503));
    render(tree());
    await pick();
    expect(await screen.findByRole('alert')).toHaveTextContent(FAILED);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(rowNode('2')).toBeInTheDocument();
  });

  test('a failed delete keeps the message and says so, and the next try clears it', async () => {
    mockDelete = () => Promise.reject(httpError(503));
    render(tree());
    await pick();
    await confirm();
    expect(screen.getByRole('alert')).toHaveTextContent(FAILED);
    expect(rowNode('2')).toBeInTheDocument();
    await pick();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  describe.each([['question'], ['delete']])('a 404 on the %s', (step) => {
    const run = async () => {
      if (step === 'question') mockDeletion = () => Promise.reject(httpError(404));
      else mockDelete = () => Promise.reject(httpError(404));
      render(tree());
      await pick();
      if (step === 'delete') await confirm();
      expect(mockCheck).toHaveBeenCalledWith('2');
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    };
    test('takes out a message somebody already deleted, without an error', async () => {
      await run();
      await waitFor(() => expect(rowNode('2')).toBeNull());
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      await waitFor(() => expect(rowNode('3')).toHaveFocus());
    });
    test.each([
      ['the check fails', () => Promise.reject(httpError(503))],
      ['the server does not call it deleted', () => Promise.resolve(false)],
    ])('keeps the message and says so when %s', async (_name, check) => {
      mockCheck = jest.fn(check);
      await run();
      expect(await screen.findByRole('alert')).toHaveTextContent(FAILED);
      expect(rowNode('2')).toBeInTheDocument();
    });
  });

  test('a slow answer opens nothing over the next pod', async () => {
    let answer;
    mockDeletion = () => new Promise((resolve) => { answer = resolve; });
    const view = render(tree());
    await pick();
    view.rerender(tree({ podId: 'p2' }));
    await act(async () => { answer({ files: [] }); });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });
});

describe('a file that ended differently', () => {
  const run = async (stays, outcome) => {
    mockDeletion = () => Promise.resolve({ files: [{ name: 'plan.pdf', stays }] });
    mockDelete = () => Promise.resolve({ msg: 'ok', files: [{ name: 'plan.pdf', outcome }] });
    render(tree());
    await pick();
    await confirm();
  };
  test.each([
    [null, 'used', "Its file, plan.pdf, stays in the pod because it's used somewhere else."],
    [null, 'unknown', "plan.pdf stays in the pod because we couldn't check whether it's used somewhere else."],
    [null, 'earlier', 'plan.pdf stays in the pod because it was uploaded earlier.'],
    [null, 'retrying', "The message was deleted, but plan.pdf couldn't be deleted yet. We'll keep trying."],
    ['used', 'deleted', 'Its file, plan.pdf, was deleted too.'],
  ])('said %s, ended %s', async (stays, outcome, text) => {
    await run(stays, outcome);
    expect(screen.getByRole('alert')).toHaveTextContent(text);
    expect(rowNode('2')).toBeNull();
  });
  test.each([[null, 'deleted'], ['used', 'used'], ['unknown', 'used'], ['earlier', 'earlier']])('said %s, ended %s: nothing to add', async (stays, outcome) => {
    await run(stays, outcome);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('around a deletion', () => {
  test('the composer stops aiming at the message', async () => {
    render(tree());
    fireEvent.click(within(rowNode('2')).getByRole('button', { name: 'Reply to ana' }));
    expect(screen.getByRole('button', { name: /cancel reply/i })).toBeInTheDocument();
    await pick();
    await confirm();
    expect(screen.queryByRole('button', { name: /cancel reply/i })).not.toBeInTheDocument();
  });

  test('deleting the newest message does not count as an arrival', async () => {
    const start = rows().slice(0, 2);
    const { container } = render(tree({ start }));
    const list = Array.from(container.querySelectorAll('*')).find((node) => node.contains(rowNode('1')) && /messages/.test(node.className));
    const scrolled = jest.fn();
    Object.defineProperties(list, {
      scrollHeight: { configurable: true, value: 3000 },
      clientHeight: { configurable: true, value: 300 },
      scrollTop: { configurable: true, writable: true, value: 100 },
      scrollTo: { configurable: true, value: scrolled },
    });
    fireEvent.wheel(list);
    fireEvent.scroll(list);
    scrolled.mockClear();
    const pill = () => container.querySelector('[class*="jump"]')?.textContent;
    const before = pill();
    expect(before).toBeTruthy();
    await pick();
    await confirm();
    expect(rowNode('2')).toBeNull();
    expect(pill()).toBe(before);
    expect(scrolled).not.toHaveBeenCalled();
  });
});

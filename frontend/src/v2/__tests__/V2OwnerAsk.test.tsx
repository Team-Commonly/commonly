// @ts-nocheck
// A teammate asked an agent that takes requests only from its owner. The owner
// opens the request as a draft in its thread, writes their own words above the
// quote, and sends an ordinary message.
import React, { useState } from 'react';
import {
  act, fireEvent, render, screen, waitFor,
} from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import axios from 'axios';
import V2Thread from '../components/V2Thread';
import { AuthContext } from '../../context/AuthContext';
import i18n from '../../i18n';
import {
  askDraftText, hasOwnWords, quoteOf, withoutQuote,
} from '../utils/ownerAskDraft';

jest.mock('../../context/SocketContext', () => ({
  useSocket: () => ({ socket: null, connected: false }),
}));

jest.mock('axios', () => {
  const mock = {
    get: jest.fn(),
    post: jest.fn(() => Promise.resolve({ data: {} })),
    patch: jest.fn(),
    put: jest.fn(() => Promise.resolve({ data: {} })),
    delete: jest.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
    interceptors: {
      request: { use: jest.fn(), eject: jest.fn() },
      response: { use: jest.fn(), eject: jest.fn() },
    },
  };
  return { __esModule: true, default: mock, ...mock };
});

beforeAll(() => { Element.prototype.scrollIntoView = jest.fn(); });

const message = (id, content, extra = {}) => ({
  id, pod_id: 'pod-1', user_id: 'u2', content, message_type: 'text',
  created_at: `2026-12-28T10:0${id}:00.000Z`, user: { username: 'ben' }, ...extra,
});
const request = message('1', '@nova summarize the launch notes');
const line = message('2', 'stored server text', {
  message_type: 'system',
  payload: {
    kind: 'system-action', action: 'owner-asked', askId: 'ask-1', actorName: 'Nova', askerName: 'Ben', ownerName: 'Ana',
  },
});
const other = message('3', 'Something else entirely');
const DRAFT = {
  id: 'ask-1', podId: 'pod-1', status: 'open', threadRootId: '1', replyToMessageId: '1',
  agent: { handle: 'nova', name: 'Nova' }, asker: { name: 'Ben', isAgent: false },
  source: { type: 'message', id: '1' }, request: 'nova summarize the launch notes\n\nThen post them.',
};
const QUOTE = '> Ben asked:\n> nova summarize the launch notes\n>\n> Then post them.';
const NOTE = "Write what you want Nova to do. Ben's words stay below as a quote.";

let draftAnswer;
let ownedAsks;
beforeEach(() => {
  sessionStorage.clear();
  draftAnswer = () => Promise.resolve({ data: DRAFT });
  ownedAsks = [{ id: 'ask-1', status: 'open', source: { type: 'message', id: '1' }, lineMessageId: '2' }];
  axios.get.mockReset();
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/owner-asks?podId=')) return Promise.resolve({ data: { asks: ownedAsks } });
    if (url.startsWith('/api/owner-asks/')) return draftAnswer(url);
    return Promise.resolve({ data: {} });
  });
});
afterEach(() => act(async () => { await i18n.changeLanguage('en'); }));

const user = { _id: 'u1', username: 'ana' };
const authValue = {
  currentUser: user, user, token: 't', loading: false, error: null, isAuthenticated: true,
};
const Location = () => {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}${location.hash}`}</div>;
};
const Harness = ({ sendSpy, messages }) => {
  const [podId, setPodId] = useState('pod-1');
  const navigate = useNavigate();
  const detail = {
    pod: { _id: podId, name: 'Launch', type: 'chat', createdBy: 'u1' },
    members: [{ _id: 'u1', username: 'ana', isBot: false }, { _id: 'u2', username: 'ben', isBot: false }],
    messages: podId === 'pod-1' ? messages : [],
    agents: [], sendMessage: sendSpy, loading: false, error: null, refresh: jest.fn(),
  };
  return (
    <>
      <V2Thread detail={detail} />
      <Location />
      <button type="button" onClick={() => setPodId((id) => (id === 'pod-1' ? 'pod-2' : 'pod-1'))}>switch pod</button>
      <button type="button" onClick={() => navigate('/v2/pods/pod-1?ask=ask-1')}>follow link</button>
    </>
  );
};
const mount = (entry = '/v2/pods/pod-1', messages = [request, line, other]) => {
  const sendSpy = jest.fn(() => Promise.resolve({ id: '9', content: 'sent' }));
  render(
    <AuthContext.Provider value={authValue}>
      <MemoryRouter initialEntries={[entry]}><Harness sendSpy={sendSpy} messages={messages} /></MemoryRouter>
    </AuthContext.Provider>,
  );
  return sendSpy;
};
const box = () => document.querySelector('.v2-composer textarea');
const send = () => screen.getByRole('button', { name: 'Send message' });
const type = (value) => fireEvent.change(box(), { target: { value, selectionStart: value.length } });
const openDraft = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Ask it yourself' }));
  await waitFor(() => expect(box().value).toContain(QUOTE));
};
const posts = () => axios.post.mock.calls.filter(([url]) => /messages|owner-asks/.test(url));

describe('asking your own agent for someone else', () => {
  test('only the owner gets the button', async () => {
    ownedAsks = [];
    mount();
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith('/api/owner-asks?podId=pod-1', expect.anything()));
    expect(screen.getByText('Ana has been asked to send this to Nova.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ask it yourself' })).not.toBeInTheDocument();
  });

  test('a pod with no such request asks the server nothing', () => {
    mount(undefined, [request]);
    expect(axios.get.mock.calls.some(([url]) => url.startsWith('/api/owner-asks'))).toBe(false);
  });

  test('opens in the request\'s thread, quoted, and sends only once the owner has written something', async () => {
    const sendSpy = mount();
    await openDraft();
    expect(box()).toHaveValue(`@nova \n\n${QUOTE}`);
    expect(screen.getByText(NOTE)).toHaveAttribute('role', 'status');
    expect(screen.getByText('↳ replying in thread')).toBeInTheDocument();
    expect(send()).toBeDisabled();
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(posts()).toEqual([]);

    const written = `@nova please do this today\n\n${QUOTE}`;
    type(written);
    expect(send()).toBeEnabled();
    ownedAsks = [{ ...ownedAsks[0], status: 'sent' }];
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(sendSpy).toHaveBeenCalledWith(written, 'text', undefined, '1', 'ask-1'));
    await waitFor(() => expect(box()).toHaveValue(''));
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Ask it yourself' })).not.toBeInTheDocument());
  });

  test('the button stays when the server doesn\'t count the message as the request', async () => {
    mount();
    await openDraft();
    type(`Look at this, not for Nova\n\n${QUOTE}`);
    const reads = () => axios.get.mock.calls.filter(([url]) => url.startsWith('/api/owner-asks?podId=')).length;
    const before = reads();
    fireEvent.click(send());
    await waitFor(() => expect(reads()).toBe(before + 1));
    await act(async () => {});
    expect(box()).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Ask it yourself' })).toBeEnabled();
  });

  test('words already typed stay above the quote', async () => {
    mount();
    type('Use the short version');
    await openDraft();
    expect(box()).toHaveValue(`Use the short version\n\n@nova \n\n${QUOTE}`);
  });

  test('opening it twice quotes it once', async () => {
    mount();
    await openDraft();
    type(`@nova today\n\n${QUOTE}`);
    fireEvent.click(screen.getByRole('button', { name: 'Ask it yourself' }));
    await act(async () => {});
    expect(box()).toHaveValue(`@nova today\n\n${QUOTE}`);
  });

  test('a send that fails keeps the draft and its request', async () => {
    const sendSpy = mount();
    sendSpy.mockResolvedValueOnce(null);
    await openDraft();
    type(`@nova today\n\n${QUOTE}`);
    fireEvent.click(send());
    await waitFor(() => expect(send()).toBeEnabled());
    fireEvent.click(send());
    await waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(2));
    expect(sendSpy.mock.calls[1][4]).toBe('ask-1');
  });

  test.each([
    ['Escape', () => fireEvent.keyDown(box(), { key: 'Escape' })],
    ['its close button', () => fireEvent.click(screen.getAllByRole('button', { name: 'Cancel reply' })[0])],
  ])('closing it with %s posts nothing and takes the quote away', async (_how, close) => {
    const sendSpy = mount();
    type('Use the short version');
    await openDraft();
    close();
    await waitFor(() => expect(box()).toHaveValue('Use the short version'));
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    expect(sendSpy).not.toHaveBeenCalled();
    fireEvent.click(send());
    await waitFor(() => expect(sendSpy).toHaveBeenCalledWith('Use the short version', 'text', undefined, undefined));
  });

  test('stays in its pod, and is there to reopen', async () => {
    mount();
    await openDraft();
    type(`@nova today\n\n${QUOTE}`);
    fireEvent.click(screen.getByRole('button', { name: 'switch pod' }));
    await waitFor(() => expect(box()).toHaveValue(''));
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'switch pod' }));
    await openDraft();
    expect(box()).toHaveValue(`@nova today\n\n${QUOTE}`);
  });

  test('an answer that arrives after leaving the pod opens nothing', async () => {
    let answer;
    draftAnswer = () => new Promise((resolve) => { answer = resolve; });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Ask it yourself' }));
    fireEvent.click(screen.getByRole('button', { name: 'switch pod' }));
    await act(async () => { answer({ data: DRAFT }); });
    expect(box()).toHaveValue('');
  });

  test('a request on a task opens outside any thread, under the task and nobody\'s name', async () => {
    draftAnswer = () => Promise.resolve({
      data: {
        ...DRAFT, threadRootId: null, replyToMessageId: null, source: { type: 'task', id: 'TASK-012' }, request: 'TASK-012: Fix it\nKeep it short.',
      },
    });
    const sendSpy = mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Ask it yourself' }));
    const quote = '> From TASK-012:\n> TASK-012: Fix it\n> Keep it short.';
    await waitFor(() => expect(box()).toHaveValue(`@nova \n\n${quote}`));
    expect(screen.getByText('Write what you want Nova to do. The task stays below as a quote.')).toBeInTheDocument();
    expect(screen.queryByText('↳ replying in thread')).not.toBeInTheDocument();
    const written = `@nova go\n\n${quote}`;
    type(written);
    fireEvent.click(send());
    await waitFor(() => expect(sendSpy).toHaveBeenCalledWith(written, 'text', undefined, undefined, 'ask-1'));
  });

  test('a file goes with the owner\'s words, not into the quote', async () => {
    mount();
    await openDraft();
    axios.post.mockResolvedValueOnce({ data: { fileName: 'k', originalName: 'notes.md', size: 5, kind: 'file' } });
    fireEvent.change(document.querySelector('.v2-composer__file'), { target: { files: [new File(['notes'], 'notes.md')] } });
    await waitFor(() => expect(box()).toHaveValue(`@nova [[upload:k|notes.md|5|file]]\n\n${QUOTE}`));
    // A file alone doesn't say what the owner wants.
    expect(send()).toBeDisabled();
  });

  test('reads in Chinese', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '我来问' }));
    await waitFor(() => expect(box().value).toMatch(/^@nova \n\n> Ben 的原话：\n> nova summarize/));
    expect(screen.getByText('写下你想让 Nova 做什么。Ben 的原话会作为引用保留在下面。')).toBeInTheDocument();
  });

  test('a task reads in Chinese', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    draftAnswer = () => Promise.resolve({ data: { ...DRAFT, source: { type: 'task', id: 'TASK-012' } } });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '我来问' }));
    await waitFor(() => expect(box().value).toMatch(/^@nova \n\n> 来自 TASK-012：\n> nova summarize/));
  });

  test('a quote of the owner\'s own above the draft stays when it closes', async () => {
    mount();
    type('> an older line\nAbout this');
    await openDraft();
    fireEvent.keyDown(box(), { key: 'Escape' });
    await waitFor(() => expect(box()).toHaveValue('> an older line\nAbout this'));
  });
});

describe('the link to a request', () => {
  test('opens the draft and leaves the address on the request', async () => {
    mount('/v2/pods/pod-1?ask=ask-1');
    await waitFor(() => expect(box()).toHaveValue(`@nova \n\n${QUOTE}`));
    expect(screen.getByTestId('location')).toHaveTextContent('/v2/pods/pod-1#message-1');
    await waitFor(() => expect(box()).toHaveFocus());
  });

  test('works again from inside the pod', async () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'follow link' }));
    await waitFor(() => expect(box()).toHaveValue(`@nova \n\n${QUOTE}`));
  });

  test.each([
    ['already sent', () => Promise.resolve({ data: { ...DRAFT, status: 'sent' } }), "You've already sent this request to Nova."],
    ['deleted', () => Promise.reject({ response: { status: 410, data: { code: 'request_gone' } } }), 'This request was deleted.'],
    ['not theirs', () => Promise.reject({ response: { status: 404 } }), "Couldn't open this request."],
  ])('a request that is %s says so and opens no draft', async (_what, answer, text) => {
    draftAnswer = answer;
    mount('/v2/pods/pod-1?ask=ask-1');
    expect(await screen.findByText(text)).toHaveAttribute('role', 'status');
    expect(box()).toHaveValue('');
    expect(screen.getByTestId('location')).not.toHaveTextContent('ask=');
  });
});

// The longest message the server takes, in both places a teammate controls.
test.each(['@', '@a', ' ', '\n', 'a\n', '> ', '[[upload:', '@nova'])('a run of %j never holds up the page', (unit) => {
  const run = unit.repeat(Math.ceil(95000 / unit.length));
  const started = performance.now();
  const quote = quoteOf(`${run.replace(/\n/g, ' ')} asked:`, run);
  const draft = askDraftText({ before: '', handle: 'nova', quote });
  expect(quote.split('\n').every((line) => line.startsWith('>'))).toBe(true);
  expect(hasOwnWords(draft, 'nova')).toBe(false);
  expect(hasOwnWords(draft.replace('@nova ', '@nova go'), 'nova')).toBe(true);
  expect(withoutQuote(draft, { handle: 'nova', quote })).toBe('');
  expect(performance.now() - started).toBeLessThan(500);
});

// @ts-nocheck
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2Thread, { loadDecisionPagesForMessageIds } from '../components/V2Thread';
import { AuthContext } from '../../context/AuthContext';

const mockGet = jest.fn();
const mockPost = jest.fn();

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    get: (...args) => mockGet(...args),
    post: (...args) => mockPost(...args),
    patch: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
    interceptors: {
      request: { use: jest.fn(), eject: jest.fn() },
      response: { use: jest.fn(), eject: jest.fn() },
    },
  },
}));

jest.mock('../../context/SocketContext', () => ({
  useSocket: () => ({ socket: null, connected: false }),
}));

jest.mock('../components/V2Avatar', () => {
  const MockAvatar = () => <span data-testid="avatar" />;
  MockAvatar.displayName = 'MockAvatar';
  return MockAvatar;
});

beforeAll(() => { Element.prototype.scrollIntoView = jest.fn(); });

const auth = {
  currentUser: { _id: 'human-1', username: 'lily' },
  user: { _id: 'human-1', username: 'lily' },
  token: 'token', loading: false, error: null, isAuthenticated: true,
  register: jest.fn(), login: jest.fn(), logout: jest.fn(), updateProfile: jest.fn(),
};

const detail = {
  pod: { _id: 'pod-1', name: 'Sharpen', description: 'Make the next cut', type: 'chat' },
  members: [{ _id: 'human-1', username: 'lily', isBot: false }],
  agents: [],
  messages: [{
    id: '42', pod_id: 'pod-1', user_id: 'agent-1',
    user: { username: 'sprint-impl', isBot: true },
    content: 'Choose one of the following approaches in prose.',
    message_type: 'text', created_at: '2026-09-05T12:00:00.000Z',
  }],
  sendMessage: jest.fn(), loading: false, error: null, sendError: null,
  hasMore: false, loadingOlder: false, loadOlder: jest.fn(), refresh: jest.fn(),
};

describe('V2Thread decision cards', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') {
        return Promise.resolve({ data: { items: [{
          id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
          actorName: 'Sprint impl', title: 'Choose the workspace cutover',
          detail: 'Which implementation should ship?',
          options: [{ label: 'Ship the rebuilt workspace', recommended: true }],
        }] } });
      }
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      return Promise.resolve({ data: {} });
    });
    mockPost.mockResolvedValue({ data: { decision: { ruling: {
      value: 'Ship the rebuilt workspace', by: 'Lily', messageId: 'ruling-42', at: '2026-09-05T12:01:00.000Z',
    } } } });
  });

  test('replaces the decision request prose at its durable message position with a live card', async () => {
    const onDecisionSettled = jest.fn();
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} onDecisionSettled={onDecisionSettled} /></MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByTestId('decision-card')).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledWith('/api/activity/decision-queue', expect.objectContaining({
      params: { podId: 'pod-1', limit: 50, offset: 0, messageIds: '42' },
    }));
    // F711: the thread asks for closed cards too, so a withdrawn card survives a reload.
    expect(mockGet).toHaveBeenCalledWith('/api/activity/decision-history', expect.objectContaining({
      params: {
        podId: 'pod-1', limit: 50, offset: 0, messageIds: '42', include: 'closed',
      },
    }));
    expect(screen.getByText('Choose the workspace cutover')).toBeInTheDocument();
    expect(screen.queryByText('Choose one of the following approaches in prose.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Rule: Ship the rebuilt workspace (Recommended)' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith(
      '/api/activity/decisions/decision-42/choose',
      { value: 'Ship the rebuilt workspace' },
      expect.anything(),
    ));
    const ruling = await screen.findByTestId('decision-ruling-row');
    expect(ruling).toHaveTextContent('Lily');
    expect(ruling).toHaveTextContent('ruled');
    expect(ruling).toHaveTextContent('Ship the rebuilt workspace');
    expect(screen.queryByTestId('decision-card')).not.toBeInTheDocument();
    expect(onDecisionSettled).toHaveBeenCalledTimes(1);
  });

  test('restores a settled card from durable history after leave and return', async () => {
    const settled = {
      id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
      title: 'Choose the workspace cutover', detail: 'Which implementation should ship?',
      options: [{ label: 'Ship the rebuilt workspace' }, { label: 'Keep the legacy chat' }],
      status: 'ruled', ruling: {
        value: 'Ship the rebuilt workspace', by: 'Lily', messageId: 'ruling-42', at: '2026-09-05T12:01:00.000Z',
      },
    };
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [settled] } });
      return Promise.resolve({ data: {} });
    });

    const first = render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByTestId('decision-ruling-row')).toHaveTextContent('Ship the rebuilt workspace');
    first.unmount();

    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByTestId('decision-ruling-row')).toHaveTextContent('Lily');
    expect(screen.queryByTestId('decision-card')).not.toBeInTheDocument();
  });

  describe('the reply that answered a card', () => {
    const GONE = 'This message was deleted.';
    const reply = {
      id: '43', pod_id: 'pod-1', user_id: 'human-1', user: { username: 'lily', isBot: false },
      content: 'after lunch', message_type: 'text', created_at: '2026-09-05T12:01:00.000Z', thread_root_id: '42',
    };
    const placeholder = {
      ...reply, content: GONE, message_type: 'system', payload: { kind: 'system-action', action: 'message-deleted' },
    };
    const page = (messages, extra = {}) => (
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={{ ...detail, messages: [...detail.messages, ...messages], ...extra }} /></MemoryRouter>
      </AuthContext.Provider>
    );
    let ruling;
    let historyFails;
    const historyReads = () => mockGet.mock.calls.filter(([url]) => url === '/api/activity/decision-history').length;
    beforeEach(() => {
      historyFails = false;
      ruling = { value: 'after lunch', by: 'lily', byName: 'Lily', messageId: '43', at: '2026-09-05T12:01:00.000Z' };
      mockGet.mockImplementation((url) => {
        if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
        if (url === '/api/activity/decision-history') {
          if (historyFails) return Promise.reject(new Error('history unavailable'));
          return Promise.resolve({ data: { items: [{
            id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42', title: 'Pick one',
            options: [{ label: 'Ship' }, { label: 'Hold' }], status: 'ruled', ruling,
          }] } });
        }
        return Promise.resolve({ data: {} });
      });
    });

    test('takes its words from the open page when it is deleted, without waiting for the next poll', async () => {
      const { rerender } = render(page([reply]));
      expect(await screen.findByTestId('decision-ruling-row')).toHaveTextContent('after lunch');
      ruling = { ...ruling, value: GONE };
      rerender(page([]));
      await waitFor(() => expect(screen.getByTestId('decision-ruling-row')).toHaveTextContent(GONE));
      expect(document.body.textContent).not.toContain('after lunch');
      expect(screen.getByTestId('decision-ruling-row')).toHaveTextContent('Lily');
    });

    describe.each([
      ['a reply that is gone', []],
      ['a reply that left its place behind', [placeholder]],
    ])('when the history cannot be read again, after %s', (_name, left) => {
      test.each([
        ['the choice, not the reason', { value: 'Hold', reason: 'wait for Ana' }, 'Hold: wait for Ana', `Hold: ${GONE}`],
        ['none of an answer they typed', { value: 'after lunch' }, 'after lunch', GONE],
      ])('it shows %s', async (_shown, answer, words, rest) => {
        ruling = { ...ruling, ...answer };
        const { rerender } = render(page([{ ...reply, content: words }]));
        expect(await screen.findByTestId('decision-ruling-row')).toHaveTextContent(words);
        const reads = historyReads();
        historyFails = true;
        rerender(page(left, { deletionOf: (id) => (id === '43' ? 'removed' : undefined) }));
        await waitFor(() => expect(historyReads()).toBeGreaterThan(reads));
        const row = screen.getByTestId('decision-ruling-row');
        expect(row).toHaveTextContent(rest);
        expect(row).toHaveTextContent('Lily');
        expect(document.body.textContent).not.toContain(answer.reason || answer.value);
      });
    });

    test('shows what was chosen when the deleted reply left its place behind', async () => {
      ruling = { ...ruling, value: 'Hold', reason: GONE };
      render(page([placeholder]));
      const row = await screen.findByTestId('decision-ruling-row');
      expect(row).toHaveTextContent(`Hold: ${GONE}`);
      expect(row).toHaveTextContent('Lily');
      expect(row).toHaveTextContent('ruled');
    });
  });

  test('keeps a settled card visible when a later history refresh fails', async () => {
    const settled = {
      id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
      title: 'Choose the workspace cutover', detail: 'Which implementation should ship?',
      options: [{ label: 'Ship the rebuilt workspace' }, { label: 'Keep the legacy chat' }],
      status: 'ruled', ruling: {
        value: 'Ship the rebuilt workspace', by: 'Lily', messageId: 'ruling-42', at: '2026-09-05T12:01:00.000Z',
      },
    };
    let historyReads = 0;
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') {
        historyReads += 1;
        return historyReads === 1
          ? Promise.resolve({ data: { items: [settled] } })
          : Promise.reject(new Error('history unavailable'));
      }
      return Promise.resolve({ data: {} });
    });

    jest.useFakeTimers();
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(await screen.findByTestId('decision-ruling-row')).toHaveTextContent('Ship the rebuilt workspace');
      expect(historyReads).toBe(1);

      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(historyReads).toBe(2));
      expect(screen.getByTestId('decision-ruling-row')).toHaveTextContent('Lily');
      expect(screen.queryByTestId('decision-card')).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  test('preserves Activity landing when hydration replaces the focused source row', async () => {
    const settled = {
      id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
      title: 'Choose the workspace cutover', detail: 'Which implementation should ship?',
      options: [{ label: 'Ship the rebuilt workspace' }], status: 'ruled',
      ruling: {
        value: 'Ship the rebuilt workspace', by: 'Lily', messageId: '43', at: '2026-09-05T12:01:00.000Z',
      },
    };
    const pending = { ...settled, status: 'pending', ruling: undefined };
    let historyReads = 0;
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [pending] } });
      if (url === '/api/activity/decision-history') {
        historyReads += 1;
        return historyReads === 1
          ? Promise.resolve({ data: { items: [] } })
          : Promise.resolve({ data: { items: [settled] } });
      }
      return Promise.resolve({ data: {} });
    });
    const settledDetail = {
      ...detail,
      messages: [
        ...detail.messages,
        {
          id: '43', pod_id: 'pod-1', user_id: 'human-1',
          user: { username: 'lily', isBot: false }, content: 'Ship the rebuilt workspace',
          message_type: 'text', created_at: '2026-09-05T12:01:00.000Z',
          thread_root_id: '42',
        },
      ],
    };

    jest.useFakeTimers();
    try {
      const { container } = render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter initialEntries={['/v2/pods/pod-1#message-42']}>
            <V2Thread detail={settledDetail} />
          </MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(await screen.findByTestId('decision-card')).toBeInTheDocument();
      await waitFor(() => expect(container.querySelector('#message-42')).toHaveClass('v2-msg--landed'));
      await waitFor(() => expect(historyReads).toBe(1));

      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(container.querySelector('#message-43')).toHaveClass('v2-msg--landed'));
      expect(document.activeElement).toBe(container.querySelector('#message-43'));
    } finally {
      jest.useRealTimers();
    }
  });

  test('preserves deliberate composer focus through settled hydration', async () => {
    const settled = {
      id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
      title: 'Choose the workspace cutover', detail: 'Which implementation should ship?',
      options: [{ label: 'Ship the rebuilt workspace' }], status: 'ruled',
      ruling: {
        value: 'Ship the rebuilt workspace', by: 'Lily', messageId: '43', at: '2026-09-05T12:01:00.000Z',
      },
    };
    const pending = { ...settled, status: 'pending', ruling: undefined };
    let historyReads = 0;
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [pending] } });
      if (url === '/api/activity/decision-history') {
        historyReads += 1;
        return historyReads === 1
          ? Promise.resolve({ data: { items: [] } })
          : Promise.resolve({ data: { items: [settled] } });
      }
      return Promise.resolve({ data: {} });
    });
    const settledDetail = {
      ...detail,
      messages: [
        ...detail.messages,
        {
          id: '43', pod_id: 'pod-1', user_id: 'human-1',
          user: { username: 'lily', isBot: false }, content: 'Ship the rebuilt workspace',
          message_type: 'text', created_at: '2026-09-05T12:01:00.000Z',
          thread_root_id: '42',
        },
      ],
    };

    jest.useFakeTimers();
    try {
      const { container } = render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter initialEntries={['/v2/pods/pod-1#message-42']}>
            <V2Thread detail={settledDetail} />
          </MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(await screen.findByTestId('decision-card')).toBeInTheDocument();
      await waitFor(() => expect(container.querySelector('#message-42')).toHaveClass('v2-msg--landed'));
      const composer = container.querySelector('textarea');
      expect(composer).toBeTruthy();
      composer.focus();

      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(historyReads).toBe(2));
      expect(composer).toHaveFocus();
      expect(container.querySelector('#message-43')).not.toHaveClass('v2-msg--landed');
    } finally {
      jest.useRealTimers();
    }
  });

  test('returns focus to a failed custom answer instead of skipping to the composer', async () => {
    mockPost.mockRejectedValueOnce(new Error('temporary failure'));
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Other…' }));
    const input = screen.getByRole('textbox', { name: 'Write your ruling…' });
    fireEvent.change(input, { target: { value: 'Hold for customer evidence' } });
    const send = screen.getByRole('button', { name: 'Send ruling' });
    send.focus();
    fireEvent.click(send);
    (document.activeElement as HTMLElement | null)?.blur();

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not be saved/i);
    await waitFor(() => expect(input).toHaveFocus());
    expect(send).not.toBeDisabled();
  });

  test('keeps a pending card visible when a later queue refresh fails', async () => {
    const pending = {
      id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
      actorName: 'Sprint impl', title: 'Choose the workspace cutover', detail: 'Which implementation should ship?',
      options: [{ label: 'Ship the rebuilt workspace' }, { label: 'Keep the legacy chat' }],
    };
    let queueReads = 0;
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') {
        queueReads += 1;
        return queueReads === 1
          ? Promise.resolve({ data: { items: [pending] } })
          : Promise.reject(new Error('queue unavailable'));
      }
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      return Promise.resolve({ data: {} });
    });

    jest.useFakeTimers();
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(await screen.findByTestId('decision-card')).toBeInTheDocument();
      expect(queueReads).toBe(1);

      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(queueReads).toBe(2));
      expect(screen.getByTestId('decision-card')).toBeInTheDocument();
      expect(screen.getByText('Choose the workspace cutover')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  test('discovers a loaded decision despite unrelated queue overflow', async () => {
    const target = {
      id: 'decision-overflow', kind: 'decision', podId: 'pod-1', messageId: '42',
      title: 'Overflow decision', detail: 'Which implementation should ship?',
      options: [{ label: 'Ship this one' }, { label: 'Keep looking' }],
    };
    mockGet.mockImplementation((url, config) => {
      if (url === '/api/activity/decision-queue') {
        expect(config?.params?.messageIds).toBe('42');
        const offset = config?.params?.offset;
        expect(offset).toBe(0);
        return Promise.resolve({ data: { items: [target], count: 51, remaining: 0, hasMore: false } });
      }
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByTestId('decision-card')).toBeInTheDocument();
    expect(screen.getByText('Overflow decision')).toBeInTheDocument();
  });

  test('chunks loaded source ids so decisions at both ends of a long transcript are retrieved', async () => {
    // Exercise the 200-id request boundary without mounting 202 message rows;
    // the card placement/rendering contract is covered by the tests above.
    const messageIds = Array.from({ length: 202 }, (_, index) => String(index));
    messageIds[0] = 'source-first';
    messageIds[201] = 'source-last';
    const first = {
      id: 'decision-first', kind: 'decision', podId: 'pod-1', messageId: 'source-first',
      title: 'First source decision', detail: 'Which first-end choice?',
      options: [{ label: 'Keep first' }],
    };
    const last = {
      id: 'decision-last', kind: 'decision', podId: 'pod-1', messageId: 'source-last',
      title: 'Last source decision', detail: 'Which last-end choice?',
      options: [{ label: 'Keep last' }],
    };
    const requests = new Map<string, string[][]>([['queue', []], ['history', []]]);
    const api = { get: jest.fn((url, config) => {
      const ids = String(config?.params?.messageIds || '').split(',').filter(Boolean);
      expect(ids.length).toBeLessThanOrEqual(200);
      expect(new Set(ids).size).toBe(ids.length);
      const key = url.endsWith('decision-queue') ? 'queue' : 'history';
      requests.get(key)?.push(ids);
      const items = key === 'queue'
        ? [first, last].filter((item) => ids.includes(item.messageId))
        : [];
      return Promise.resolve({ items, hasMore: false });
    }) };

    const [queue, history] = await Promise.all([
      loadDecisionPagesForMessageIds(api, '/api/activity/decision-queue', 'pod-1', messageIds),
      loadDecisionPagesForMessageIds(api, '/api/activity/decision-history', 'pod-1', messageIds),
    ]);

    expect(queue.items).toEqual([first, last]);
    expect(history.items).toEqual([]);
    expect(requests.get('queue')).toHaveLength(2);
    expect(requests.get('history')).toHaveLength(2);
    expect(requests.get('queue')?.[0]).toContain('source-first');
    expect(requests.get('queue')?.[1]).toContain('source-last');
  });

  test('keeps authored option order while labeling a later recommended option', async () => {
    const authored = {
      id: 'decision-authored-order', kind: 'decision', podId: 'pod-1', messageId: '42',
      title: 'Choose the workspace cutover', detail: 'Which implementation should ship?',
      options: [{ label: 'Hold for review' }, { label: 'Ship the rebuilt workspace', recommended: true }],
    };
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [authored] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      return Promise.resolve({ data: {} });
    });

    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );

    const first = await screen.findByRole('button', { name: 'Hold for review' });
    const second = screen.getByRole('button', { name: 'Rule: Ship the rebuilt workspace (Recommended)' });
    expect(first).toHaveClass('v2-decision-card__choice--primary');
    expect(second).not.toHaveClass('v2-decision-card__choice--primary');
    expect(second).not.toHaveTextContent('Recommended');
    expect(within(second.parentElement as HTMLElement).getByText('Recommended')).toBeInTheDocument();
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // ADR-037 Phase 1: a hand-back card shows the record behind it.
  test('a hand-back card reads the pod hand-back list and shows the asked, provenance and plan', async () => {
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') {
        return Promise.resolve({ data: { items: [{
          id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
          actorName: 'claude', title: 'Plan: fix the flaky login test',
          options: [{ label: 'Accept' }, { label: 'Refuse' }],
          allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
          subject: { type: 'hand_back', id: 'hb-1', stage: 'plan' },
        }] } });
      }
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/pods/pod-1/hand-backs') {
        return Promise.resolve({ data: {
          handBacks: [{
            id: 'hb-1', status: 'plan_sent',
            asked: { text: 'Fix the flaky login test', provenance: 'task', requesterUserId: 'human-2' },
            plan: { text: 'Pin the clock.' },
          }],
          people: { 'human-2': 'alice' },
        } });
      }
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByText('Requester: alice, who created the task.')).toBeInTheDocument();
    // Review note 8: the record is read by id, not found in the newest page.
    expect(mockGet).toHaveBeenCalledWith('/api/pods/pod-1/hand-backs', expect.objectContaining({
      params: { ids: 'hb-1', chain: '1' },
    }));
    expect(screen.getByText('Pin the clock.')).toBeInTheDocument();
    expect(screen.getByLabelText('Your reason (required)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Other…' })).not.toBeInTheDocument();
  });
  // F729: in the thread, a hand-back's changed message quotes the loaded
  // message and lands on it; the record shows once; Next reads the label.
  // The card row renders on two paths: a top-level message, and a reply in a
  // thread (here, a reply in the summary's own thread).
  test.each([
    ['a top-level message', false],
    ['a thread reply', true],
  ])('a hand-back result card as %s quotes the changed message, lands on it, and names Next by its label', async (_where, asReply) => {
    const withSummary = {
      ...detail,
      messages: [
        {
          id: '41', pod_id: 'pod-1', user_id: 'human-2', user: { username: 'alice', isBot: false },
          content: 'Here is the summary of the fix', message_type: 'text', created_at: '2026-09-05T11:59:00.000Z',
        },
        ...detail.messages.map((message) => (asReply ? { ...message, thread_root_id: '41' } : message)),
      ],
    };
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') {
        return Promise.resolve({ data: { items: [{
          id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
          actorName: 'claude', title: 'Result: fix the flaky login test',
          detail: 'Changed:\n- message: 41 (the summary)\n\nChecked:\n- nothing listed',
          options: [{ label: 'Accept' }, { label: 'Refuse' }],
          allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
          subject: { type: 'hand_back', id: 'hb-2', stage: 'result' },
        }] } });
      }
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/pods/pod-1/hand-backs') {
        return Promise.resolve({ data: {
          handBacks: [{
            id: 'hb-2', status: 'handed_back',
            asked: { text: 'Fix the flaky login test', provenance: 'task', requesterUserId: 'human-2' },
            plan: { text: 'Pin the clock.' },
            changed: [{ kind: 'message', ref: '41', note: 'the summary' }],
            checked: [], unverified: [],
            next: { agentUserId: 'agent-9', agentName: 'codex', instanceId: 'default' },
          }],
          people: { 'human-2': 'alice' },
          names: { 'agent-9': 'Codex Reviewer' },
        } });
      }
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        {/* A thread starts folded; landing on the card opens it. */}
        <MemoryRouter initialEntries={asReply ? ['/v2/pods/pod-1#message-42'] : undefined}>
          <V2Thread detail={withSummary} />
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    const card = (await screen.findByText('Next: Codex Reviewer')).closest('[data-testid="decision-card"]');
    const quote = within(card).getByRole('link', { name: /alice.*Here is the summary of the fix/ });
    expect(within(card).queryByText(/Changed:\s*- message/)).not.toBeInTheDocument();
    Element.prototype.scrollIntoView.mockClear();
    fireEvent.click(quote);
    expect(Element.prototype.scrollIntoView.mock.instances.map((el) => el.id)).toContain('message-41');
  });

  // F709: a pod member outside the card's decider queue (the hand-back's
  // requester) sees the open card read-only: who it waits on, the record, and
  // no way to rule it.
  const openReadOnly = {
    id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42', status: 'pending',
    actorName: 'claude', title: 'Plan: fix the flaky login test', detail: 'Go ahead with this plan?',
    options: [{ label: 'Accept' }, { label: 'Refuse' }],
    subject: { type: 'hand_back', id: 'hb-1', stage: 'plan' },
    waitingOn: ['Bea Ruiz', 'Dan'], readOnly: true,
  };
  const planRecord = {
    data: {
      handBacks: [{
        id: 'hb-1', status: 'plan_sent', reviewerUserId: 'bea',
        asked: { text: 'Fix the flaky login test', provenance: 'message', requesterUserId: 'human-1' },
        plan: { text: 'Pin the clock.' },
      }],
      people: { 'human-1': 'lily', bea: 'bea' },
      names: { bea: 'Bea Ruiz' },
    },
  };

  test('a requester sees the open hand-back card read-only, with who it waits on and its record', async () => {
    mockGet.mockImplementation((url, config) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/pods/pod-1/decision-cards') {
        expect(config?.params).toMatchObject({ podId: 'pod-1', messageIds: '42' });
        return Promise.resolve({ data: { items: [openReadOnly] } });
      }
      if (url === '/api/pods/pod-1/hand-backs') {
        expect(config?.params).toEqual({ ids: 'hb-1', chain: '1' });
        return Promise.resolve(planRecord);
      }
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    const card = await screen.findByTestId('decision-card');
    expect(within(card).getByTestId('decision-card-waiting')).toHaveTextContent('Waiting on Bea Ruiz and Dan to decide.');
    expect(await within(card).findByText('Pin the clock.')).toBeInTheDocument();
    expect(within(card).queryByRole('button')).toBeNull();
    expect(within(card).queryByLabelText('Your reason (required)')).toBeNull();
    // The card stands in for the request prose, as the decider's does.
    expect(screen.queryByText('Choose one of the following approaches in prose.')).not.toBeInTheDocument();
  });

  test('a card in the viewer\'s own queue stays theirs to rule; the read-only copy never replaces it', async () => {
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') {
        const { readOnly, waitingOn, ...mine } = openReadOnly;
        return Promise.resolve({ data: { items: [{
          ...mine, allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
        }] } });
      }
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/pods/pod-1/decision-cards') return Promise.resolve({ data: { items: [openReadOnly] } });
      if (url === '/api/pods/pod-1/hand-backs') return Promise.resolve(planRecord);
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    const card = await screen.findByTestId('decision-card');
    expect(await within(card).findByRole('button', { name: 'Accept' })).toBeInTheDocument();
    expect(within(card).getByLabelText('Your reason (required)')).toBeInTheDocument();
    expect(within(card).queryByTestId('decision-card-waiting')).toBeNull();
  });

  test('a read-only card from another pod, or one not marked read-only, is not shown', async () => {
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/pods/pod-1/decision-cards') {
        return Promise.resolve({ data: { items: [
          { ...openReadOnly, podId: 'pod-2' },
          { ...openReadOnly, readOnly: undefined },
        ] } });
      }
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith('/api/pods/pod-1/decision-cards', expect.anything()));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('decision-card')).not.toBeInTheDocument();
    expect(screen.getByText('Choose one of the following approaches in prose.')).toBeInTheDocument();
  });

  // A failed read-only refresh keeps the card, and its record too: another
  // hand-back card in the thread still triggers a record fetch on that poll,
  // and that fetch never asked for the kept card's record.
  test('a failed read-only refresh keeps the card already shown, with its record', async () => {
    let openReads = 0;
    let handBackReads = 0;
    const mine = {
      id: 'decision-43', kind: 'decision', podId: 'pod-1', messageId: '43', status: 'pending',
      actorName: 'claude', title: 'Plan: tidy the login page',
      options: [{ label: 'Accept' }, { label: 'Refuse' }],
      allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
      subject: { type: 'hand_back', id: 'hb-9', stage: 'plan' },
    };
    const records = {
      'hb-1': planRecord.data.handBacks[0],
      'hb-9': { ...planRecord.data.handBacks[0], id: 'hb-9', plan: { text: 'Move the button.' } },
    };
    mockGet.mockImplementation((url, config) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [mine] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/pods/pod-1/decision-cards') {
        openReads += 1;
        return openReads === 1
          ? Promise.resolve({ data: { items: [openReadOnly] } })
          : Promise.reject(new Error('read unavailable'));
      }
      if (url === '/api/pods/pod-1/hand-backs') {
        handBackReads += 1;
        const handBacks = String(config?.params?.ids || '').split(',').map((id) => records[id]).filter(Boolean);
        return Promise.resolve({ data: { ...planRecord.data, handBacks } });
      }
      return Promise.resolve({ data: {} });
    });
    const twoCards = {
      ...detail,
      messages: [...detail.messages, {
        id: '43', pod_id: 'pod-1', user_id: 'agent-1', user: { username: 'sprint-impl', isBot: true },
        content: 'A second plan in prose.', message_type: 'text', created_at: '2026-09-05T12:05:00.000Z',
      }],
    };
    jest.useFakeTimers();
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={twoCards} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(await screen.findByTestId('decision-card-waiting')).toBeInTheDocument();
      expect(await screen.findByText('Pin the clock.')).toBeInTheDocument();
      const readsBefore = handBackReads;
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(openReads).toBe(2));
      await waitFor(() => expect(handBackReads).toBeGreaterThan(readsBefore));
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByTestId('decision-card-waiting')).toHaveTextContent('Waiting on Bea Ruiz and Dan to decide.');
      expect(screen.getByText('Pin the clock.')).toBeInTheDocument();
      expect(screen.getByText('Move the button.')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  // History can confirm a shown read-only card closed while the read-only
  // refresh fails and keeps its pending copy. The close is final, so the
  // card reads closed, not waiting.
  test('a close history confirms replaces a pending copy a failed refresh kept', async () => {
    let polls = 0;
    const closedNow = {
      ...openReadOnly, status: 'closed', ruling: null, closedAt: '2026-12-06T13:00:00.000Z',
    };
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') {
        polls += 1;
        return Promise.resolve({ data: { items: polls === 1 ? [] : [closedNow] } });
      }
      if (url === '/api/pods/pod-1/decision-cards') {
        return polls <= 1
          ? Promise.resolve({ data: { items: [openReadOnly] } })
          : Promise.reject(new Error('read unavailable'));
      }
      if (url === '/api/pods/pod-1/hand-backs') return Promise.resolve(planRecord);
      return Promise.resolve({ data: {} });
    });
    jest.useFakeTimers();
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(await screen.findByTestId('decision-card-waiting')).toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(polls).toBe(2));
      const card = await screen.findByTestId('decision-card');
      await waitFor(() => expect(within(card).getByText('This card was withdrawn. Nothing to rule.')).toBeInTheDocument());
      expect(screen.queryByTestId('decision-card-waiting')).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  // The same for the viewer's own card: a failed queue refresh keeps it, but
  // history says it closed.
  test('a close history confirms replaces the viewer\'s own card a failed queue refresh kept', async () => {
    let polls = 0;
    const mine = {
      id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42', status: 'pending',
      title: 'Approve the cutover', options: [{ label: 'Approve' }, { label: 'Hold' }],
    };
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-history') {
        polls += 1;
        return Promise.resolve({ data: { items: polls === 1 ? [] : [{ ...mine, status: 'closed', ruling: null }] } });
      }
      if (url === '/api/activity/decision-queue') {
        return polls <= 1 ? Promise.resolve({ data: { items: [mine] } }) : Promise.reject(new Error('read unavailable'));
      }
      return Promise.resolve({ data: {} });
    });
    jest.useFakeTimers();
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(polls).toBe(2));
      const card = await screen.findByTestId('decision-card');
      await waitFor(() => expect(within(card).getByText('This card was withdrawn. Nothing to rule.')).toBeInTheDocument());
      expect(within(card).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  // The pod-wide read leaves out a card the viewer may rule (the server
  // decides that now, not from their queue row), so a decider whose queue row
  // wasn't written yet sees no card at first, never a read-only copy, and
  // gets their ruling controls once the row is there.
  test('a decider whose queue row lands after the first poll gets their controls, never a read-only copy', async () => {
    let polls = 0;
    const mine = {
      ...openReadOnly, readOnly: undefined, waitingOn: undefined,
      allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
    };
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') {
        polls += 1;
        return Promise.resolve({ data: { items: polls === 1 ? [] : [mine] } });
      }
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/pods/pod-1/decision-cards') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/pods/pod-1/hand-backs') return Promise.resolve(planRecord);
      return Promise.resolve({ data: {} });
    });
    jest.useFakeTimers();
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      await waitFor(() => expect(polls).toBe(1));
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId('decision-card-waiting')).not.toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(polls).toBe(2));
      const card = await screen.findByTestId('decision-card');
      expect(await within(card).findByLabelText('Your reason (required)')).toBeInTheDocument();
      expect(within(card).queryByTestId('decision-card-waiting')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test('hand-back records are read in batches of 100, so a card past the first 100 still shows its record', async () => {
    const card = (index: number, messageId: string) => ({
      id: `decision-${index}`, kind: 'decision', podId: 'pod-1', messageId,
      actorName: 'claude', title: `Plan ${index}`,
      options: [{ label: 'Accept' }, { label: 'Refuse' }],
      allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
      subject: { type: 'hand_back', id: `hb-${index}`, stage: 'plan' },
    });
    // 100 other open hand-back cards come first; the one in this thread is the 101st.
    const items = [...Array.from({ length: 100 }, (_, index) => card(index, String(5000 + index))), card(100, '42')];
    const batches: string[][] = [];
    mockGet.mockImplementation((url, config) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/pods/pod-1/hand-backs') {
        const ids = String(config?.params?.ids || '').split(',').filter(Boolean);
        batches.push(ids);
        return Promise.resolve({ data: {
          handBacks: ids.map((id) => ({
            id, status: 'plan_sent', asked: { text: `Asked for ${id}`, provenance: 'task', requesterUserId: `person-${id}` },
            plan: { text: `Plan for ${id}` },
          })),
          people: Object.fromEntries(ids.map((id) => [`person-${id}`, `name-${id}`])),
        } });
      }
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByText('Requester: name-hb-100, who created the task.')).toBeInTheDocument();
    expect(screen.getByText('Plan for hb-100')).toBeInTheDocument();
    expect(batches.slice(0, 2).map((ids) => ids.length)).toEqual([100, 1]);
  });

  // F687: a ruled hand-back card keeps its record instead of collapsing into
  // the reviewer's ruling reply, and its history reaches the earlier attempt.
  test('a ruled hand-back card stays a card with its record, its ruling and its history', async () => {
    const settled = {
      id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
      actorName: 'claude-code', title: 'Result: fix the flaky login test',
      options: [{ label: 'Accept' }, { label: 'Refuse' }],
      subject: { type: 'hand_back', id: 'hb-2', stage: 'result' },
      status: 'ruled', ruling: {
        value: 'Refuse', reason: 'Fix the race, not the clock', by: 'bea', byName: 'Bea',
        messageId: 'ruling-42', at: '2026-12-01T14:00:00.000Z',
      },
    };
    const ruled = (verdict, reason) => ({ verdict, reason, byUserId: 'bea', at: '2026-12-01T10:00:00.000Z' });
    const base = {
      authorAgentUserId: 'agent-claude', agentName: 'claude-code', ownerInstalledBy: 'alice', ownerUserId: null,
      reviewerUserId: 'bea', asked: { text: 'Fix the flaky login test', provenance: 'message', requesterUserId: 'carl' },
      withdrawnBy: null,
    };
    mockGet.mockImplementation((url, config) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [settled] } });
      if (url === '/api/pods/pod-1/hand-backs') {
        expect(config?.params).toEqual({ ids: 'hb-2', chain: '1' });
        return Promise.resolve({ data: {
          handBacks: [
            { ...base, id: 'hb-2', status: 'refused', supersedes: 'hb-1', createdAt: '2026-12-01T12:00:00.000Z',
              plan: { text: 'Find the race in the session refresh.' }, planRuling: ruled('Accept', 'Go'),
              handedBackAt: '2026-12-01T13:00:00.000Z', handbackRuling: ruled('Refuse', 'Fix the race, not the clock'),
              changed: [{ kind: 'pr', ref: 'https://example.com/pull/8' }], checked: [{ what: 'spec', how: 'ran it' }], unverified: [] },
            { ...base, id: 'hb-1', status: 'plan_refused', supersedes: null, createdAt: '2026-12-01T09:00:00.000Z',
              plan: { text: 'Pin the clock.' }, planRuling: ruled('Refuse', 'Pinning hides the race'), handbackRuling: null, handedBackAt: null },
          ],
          people: { alice: 'alice', bea: 'bea', carl: 'carl', 'agent-claude': 'botclaude' },
          names: { alice: 'Alice Wu', bea: 'Bea', carl: 'Carl', 'agent-claude': 'Scribe' },
        } });
      }
      return Promise.resolve({ data: {} });
    });
    const page = (shown) => (
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={shown} /></MemoryRouter>
      </AuthContext.Provider>
    );
    const { rerender } = render(page(detail));
    const card = await screen.findByTestId('decision-card');
    expect(await within(card).findByText('Scribe for Alice Wu')).toBeInTheDocument();
    expect(within(card).getByRole('status')).toHaveTextContent('Bea ruled: Refuse. Fix the race, not the clock');
    expect(within(card).getByText('Find the race in the session refresh.')).toBeInTheDocument();
    expect(within(card).getByText('Redo of an earlier attempt')).toBeInTheDocument();
    const history = within(card).getByTestId('handback-history');
    expect(history).toHaveTextContent('Plan refused by Bea');
    expect(history).toHaveTextContent('“Pinning hides the race”');
    expect(screen.queryByTestId('decision-ruling-row')).not.toBeInTheDocument();

    // The reply behind the ruling is deleted: the verdict stays, the reason goes from both places.
    rerender(page({ ...detail, deletionOf: (id) => (id === 'ruling-42' ? 'removed' : undefined) }));
    expect(within(card).getByRole('status')).toHaveTextContent('Bea ruled: Refuse. This message was deleted.');
    expect(card).not.toHaveTextContent('Fix the race, not the clock');
    expect(history).toHaveTextContent('“Pinning hides the race”');
  });

  // F711: a card withdrawn before anyone ruled read "withdrawn" live and, after a
  // reload, vanished back into the request's prose. It now reads the same both ways.
  test('a withdrawn hand-back card still reads withdrawn after a reload, with its record', async () => {
    const closed = {
      id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
      actorName: 'claude-code', title: 'Plan: fix the flaky login test',
      options: [{ label: 'Accept' }, { label: 'Refuse' }],
      subject: { type: 'hand_back', id: 'hb-2', stage: 'plan' },
      status: 'closed', ruling: null, closedAt: '2026-12-01T13:00:00.000Z',
    };
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [closed] } });
      if (url === '/api/pods/pod-1/hand-backs') {
        return Promise.resolve({ data: {
          handBacks: [{
            id: 'hb-2', status: 'withdrawn', supersedes: null, createdAt: '2026-12-01T12:00:00.000Z',
            authorAgentUserId: 'agent-claude', agentName: 'claude-code', ownerInstalledBy: 'alice', ownerUserId: null,
            reviewerUserId: 'bea', asked: { text: 'Fix the flaky login test', provenance: 'message', requesterUserId: 'carl' },
            plan: { text: 'Pin the clock.' }, planRuling: null, handbackRuling: null, handedBackAt: null,
            withdrawnBy: { kind: 'human', userId: 'alice' },
          }],
          people: { alice: 'alice', bea: 'bea', carl: 'carl', 'agent-claude': 'botclaude' },
          names: { alice: 'Alice Wu', bea: 'Bea', carl: 'Carl', 'agent-claude': 'Scribe' },
        } });
      }
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    const card = await screen.findByTestId('decision-card');
    expect(await within(card).findByText('Pin the clock.')).toBeInTheDocument();
    expect(within(card).getByText('This card was withdrawn. Nothing to rule.')).toBeInTheDocument();
    expect(within(card).getByTestId('handback-history')).toHaveTextContent('Withdrawn by Alice Wu');
    expect(within(card).queryByRole('button', { name: /^Rule: / })).not.toBeInTheDocument();
    expect(screen.queryByText('Choose one of the following approaches in prose.')).not.toBeInTheDocument();
  });

  test('a closed card that is not a hand-back reads closed after a reload, not as the request\'s prose', async () => {
    const closed = {
      id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
      title: 'Approve the cutover', options: [{ label: 'Approve' }, { label: 'Hold' }],
      status: 'closed', ruling: null, closedAt: '2026-12-01T13:00:00.000Z',
    };
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [closed] } });
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    const card = await screen.findByTestId('decision-card');
    expect(within(card).getByText('Approve the cutover')).toBeInTheDocument();
    expect(within(card).getByText('This card was withdrawn. Nothing to rule.')).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /^Rule: / })).not.toBeInTheDocument();
    expect(screen.queryByText('Choose one of the following approaches in prose.')).not.toBeInTheDocument();
    expect(screen.queryByTestId('decision-ruling-row')).not.toBeInTheDocument();
  });

  // F735: a card a person closed names them after a reload, not "withdrawn".
  test('a card its owner closed names them after a reload', async () => {
    const closed = {
      id: 'decision-43', kind: 'decision', podId: 'pod-1', messageId: '42',
      title: 'Approve the cutover', options: [{ label: 'Approve' }, { label: 'Hold' }],
      status: 'closed', ruling: null, closedAt: '2026-12-01T13:00:00.000Z', closedBy: { name: 'Alice Chen' },
    };
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [closed] } });
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    const card = await screen.findByTestId('decision-card');
    expect(within(card).getByText('Alice Chen closed this card. Nothing to rule.')).toBeInTheDocument();
    expect(within(card).queryByText('This card was withdrawn. Nothing to rule.')).not.toBeInTheDocument();
  });

  test('an open card wins over a closed row for the same message', async () => {
    const closed = {
      id: 'decision-41', kind: 'decision', podId: 'pod-1', messageId: '42',
      title: 'An older card', options: [{ label: 'A' }], status: 'closed', ruling: null,
    };
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') {
        return Promise.resolve({ data: { items: [{
          id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
          title: 'Choose the workspace cutover', options: [{ label: 'Ship the rebuilt workspace' }],
        }] } });
      }
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [closed] } });
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    const card = await screen.findByTestId('decision-card');
    expect(within(card).getByText('Choose the workspace cutover')).toBeInTheDocument();
    expect(within(card).queryByText('This card was withdrawn. Nothing to rule.')).not.toBeInTheDocument();
  });

  test('a ruled card that is not a hand-back still becomes the ruling', async () => {
    const settled = {
      id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
      title: 'Choose the workspace cutover', options: [{ label: 'Ship it' }, { label: 'Wait' }],
      status: 'ruled', ruling: { value: 'Ship it', by: 'Lily', messageId: 'ruling-42', at: '2026-09-05T12:01:00.000Z' },
    };
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [settled] } });
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByTestId('decision-ruling-row')).toHaveTextContent('Ship it');
    expect(screen.queryByTestId('decision-card')).not.toBeInTheDocument();
    expect(mockGet).not.toHaveBeenCalledWith('/api/pods/pod-1/hand-backs', expect.anything());
  });

  test('a failed queue read keeps the record of an open hand-back card', async () => {
    const card = (id, messageId, stage, extra = {}) => ({
      id: `decision-${id}`, kind: 'decision', podId: 'pod-1', messageId,
      actorName: 'claude-code', title: `Plan ${id}`,
      options: [{ label: 'Accept' }, { label: 'Refuse' }],
      allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
      subject: { type: 'hand_back', id, stage }, ...extra,
    });
    const open = card('hb-open', '42', 'plan');
    const ruled = card('hb-ruled', '77', 'result', {
      status: 'ruled', ruling: { value: 'Accept', by: 'bea', byName: 'Bea', messageId: 'ruling-77' },
    });
    let queueReads = 0;
    mockGet.mockImplementation((url, config) => {
      if (url === '/api/activity/decision-queue') {
        queueReads += 1;
        return queueReads === 1 ? Promise.resolve({ data: { items: [open] } }) : Promise.reject(new Error('429'));
      }
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [ruled] } });
      if (url === '/api/pods/pod-1/hand-backs') {
        const ids = String(config?.params?.ids || '').split(',').filter(Boolean);
        return Promise.resolve({ data: {
          handBacks: ids.map((id) => ({
            id, status: id === 'hb-open' ? 'plan_sent' : 'accepted',
            asked: { text: `Asked for ${id}`, provenance: 'task', requesterUserId: 'carl' }, plan: { text: `Plan text for ${id}` },
          })),
          people: { carl: 'carl' },
        } });
      }
      return Promise.resolve({ data: {} });
    });
    jest.useFakeTimers();
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(await screen.findByText('Plan text for hb-open')).toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(queueReads).toBe(2));
      // The second record read asked only for the ruled card's id; the open
      // card, kept because its queue read failed, still shows its record.
      await waitFor(() => expect(mockGet).toHaveBeenLastCalledWith(
        '/api/pods/pod-1/hand-backs', expect.objectContaining({ params: { ids: 'hb-ruled', chain: '1' } }),
      ));
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByText('Plan text for hb-open')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  test('a link to the ruling reply of a kept hand-back card lands on the card', async () => {
    const settled = {
      id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
      actorName: 'claude-code', title: 'Result: fix the flaky login test',
      options: [{ label: 'Accept' }, { label: 'Refuse' }],
      subject: { type: 'hand_back', id: 'hb-2', stage: 'result' },
      status: 'ruled', ruling: { value: 'Accept', by: 'lily', byName: 'Lily', messageId: '43', at: '2026-09-05T12:01:00.000Z' },
    };
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [settled] } });
      if (url === '/api/pods/pod-1/hand-backs') {
        return Promise.resolve({ data: {
          handBacks: [{ id: 'hb-2', status: 'accepted', asked: { text: 'Fix it', provenance: 'task', requesterUserId: 'carl' }, plan: { text: 'The kept plan' } }],
          people: { carl: 'carl' },
        } });
      }
      return Promise.resolve({ data: {} });
    });
    const withRuling = {
      ...detail,
      messages: [...detail.messages, {
        id: '43', pod_id: 'pod-1', user_id: 'human-1', user: { username: 'lily', isBot: false },
        content: 'Accept', message_type: 'text', created_at: '2026-09-05T12:01:00.000Z', thread_root_id: '42',
      }],
    };
    const { container } = render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter initialEntries={['/v2/pods/pod-1#message-43']}>
          <V2Thread detail={withRuling} />
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByText('The kept plan')).toBeInTheDocument();
    // The durable ruling reply stays hidden; the kept card answers for it.
    expect(container.querySelector('#message-43')).toBeNull();
    const card = container.querySelector('#message-42');
    expect(card).toHaveAttribute('data-source-message-id', '43');
    await waitFor(() => expect(card).toHaveClass('v2-msg--landed'));
  });

  test('a ruled hand-back whose record cannot be read falls back to the ruling', async () => {
    const settled = {
      id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
      actorName: 'claude-code', title: 'Result: fix the flaky login test',
      options: [{ label: 'Accept' }, { label: 'Refuse' }],
      subject: { type: 'hand_back', id: 'hb-2', stage: 'result' },
      status: 'ruled', ruling: { value: 'Accept', by: 'bea', byName: 'Bea', messageId: 'ruling-42', at: '2026-12-01T14:00:00.000Z' },
    };
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [settled] } });
      if (url === '/api/pods/pod-1/hand-backs') return Promise.reject(new Error('Hand-backs need PostgreSQL'));
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByTestId('decision-ruling-row')).toHaveTextContent('Accept');
    expect(screen.queryByTestId('decision-card')).not.toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledWith('/api/pods/pod-1/hand-backs', expect.anything());
  });

  // F655: the owner has no queue row for their own agent's approval card. The
  // thread reads it from decision-waiting and shows it disabled, with the
  // hand-back record, rather than as bare prose.
  test('an owner\'s card from decision-waiting that they may now rule (the teammate left) is enabled', async () => {
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-waiting') {
        return Promise.resolve({ data: { items: [{
          id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
          actorName: 'claude', title: 'Merge the migration?',
          options: [{ label: 'Merge' }, { label: 'Hold' }], viewerMayRule: true,
        }], hasMore: false } });
      }
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByTestId('decision-card')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Merge' })).toBeEnabled();
    expect(screen.queryByText(/so someone else in the pod rules it/)).not.toBeInTheDocument();
  });

  const waitingCard = {
    id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
    actorName: 'claude', title: 'Merge the migration?',
    options: [{ label: 'Merge' }, { label: 'Hold' }], viewerMayRule: false, viewerReason: 'owner', viewerIsOwner: true,
  };

  // F709: the open-card read returns every pending card in the pod, the
  // viewer's own included. Until the viewer's own reads have answered once, a
  // copy would stand in for their card, so none shows.
  const firstReadFails = (failing, ownCards) => {
    let ownReads = 0;
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/pods/pod-1/decision-cards') {
        const { viewerMayRule, viewerReason, viewerIsOwner, allowedValues, ...card } = ownCards[0];
        return Promise.resolve({ data: { items: [{ ...card, readOnly: true, waitingOn: ['Lily'] }] } });
      }
      if (url === failing) {
        ownReads += 1;
        return ownReads === 1 ? Promise.reject(new Error('429')) : Promise.resolve({ data: { items: ownCards, hasMore: false } });
      }
      if (url === '/api/activity/decision-queue' || url === '/api/activity/decision-waiting') {
        return Promise.resolve({ data: { items: [], hasMore: false } });
      }
      return Promise.resolve({ data: {} });
    });
    return () => ownReads;
  };

  test('a decider whose first queue read fails never sees their own card read-only', async () => {
    const mine = {
      id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
      actorName: 'Sprint impl', title: 'Choose the workspace cutover',
      options: [{ label: 'Ship the rebuilt workspace' }, { label: 'Keep the legacy chat' }],
    };
    const reads = firstReadFails('/api/activity/decision-queue', [mine]);
    jest.useFakeTimers();
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      await waitFor(() => expect(mockGet).toHaveBeenCalledWith('/api/pods/pod-1/decision-cards', expect.anything()));
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId('decision-card-waiting')).not.toBeInTheDocument();
      expect(screen.getByText('Choose one of the following approaches in prose.')).toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(reads()).toBe(2));
      expect(await screen.findByRole('button', { name: 'Ship the rebuilt workspace' })).toBeEnabled();
      expect(screen.queryByTestId('decision-card-waiting')).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  test('an owner whose first waiting read fails gets the owner\'s card once it answers, never the read-only copy', async () => {
    const reads = firstReadFails('/api/activity/decision-waiting', [waitingCard]);
    jest.useFakeTimers();
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      await waitFor(() => expect(mockGet).toHaveBeenCalledWith('/api/pods/pod-1/decision-cards', expect.anything()));
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId('decision-card-waiting')).not.toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(reads()).toBe(2));
      expect(await screen.findByRole('button', { name: 'Close card' })).toBeEnabled();
      expect(screen.queryByTestId('decision-card-waiting')).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  // F709: the viewer's own reads cover the messages they were asked about. A
  // message loaded later gets a read-only card only once a queue read and a
  // waiting read have both answered for it; a card already shown stays.
  test('a message loaded after the first good poll gets a read-only card only once the viewer\'s own reads cover it', async () => {
    const older = {
      id: '41', pod_id: 'pod-1', user_id: 'agent-1',
      user: { username: 'sprint-impl', isBot: true },
      content: 'An older ask, in prose.',
      message_type: 'text', created_at: '2026-09-05T11:00:00.000Z',
    };
    const mine41 = {
      id: 'decision-41', kind: 'decision', podId: 'pod-1', messageId: '41',
      actorName: 'Sprint impl', title: 'Pick the older option',
      options: [{ label: 'Older A' }, { label: 'Older B' }],
    };
    const readOnly41 = { ...mine41, readOnly: true, waitingOn: ['Lily'] };
    let queueReads = 0;
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-waiting') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-queue') {
        queueReads += 1;
        if (queueReads === 2) return Promise.reject(new Error('429'));
        return Promise.resolve({ data: { items: queueReads >= 3 ? [mine41] : [] } });
      }
      if (url === '/api/pods/pod-1/decision-cards') return Promise.resolve({ data: { items: [openReadOnly, readOnly41] } });
      if (url === '/api/pods/pod-1/hand-backs') return Promise.resolve(planRecord);
      return Promise.resolve({ data: {} });
    });
    jest.useFakeTimers();
    try {
      const view = (messages) => (
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={{ ...detail, messages }} /></MemoryRouter>
        </AuthContext.Provider>
      );
      const { rerender } = render(view(detail.messages));
      // Poll 1 covers message 42 only: its read-only card shows.
      expect(await screen.findByTestId('decision-card-waiting')).toHaveTextContent('Waiting on Bea Ruiz and Dan to decide.');
      // The older message loads; poll 2's queue read fails, so nothing covers 41.
      rerender(view([older, ...detail.messages]));
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(queueReads).toBe(2));
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByText('An older ask, in prose.')).toBeInTheDocument();
      expect(screen.getAllByTestId('decision-card-waiting')).toHaveLength(1);
      // Poll 3 answers: 41 is the viewer's own card to rule, never the copy.
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(queueReads).toBe(3));
      expect(await screen.findByRole('button', { name: 'Older A' })).toBeEnabled();
      expect(screen.getAllByTestId('decision-card-waiting')).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  // A poll that throws clears the viewer's own cards, so what their reads
  // covered goes too: a read-only copy waits for the next good reads.
  test('after a poll that throws, a read-only card waits for the viewer\'s next good reads', async () => {
    let queueReads = 0;
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-waiting') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-queue') {
        queueReads += 1;
        if (queueReads === 2) return Promise.resolve({ data: { items: [null] } });
        if (queueReads === 3) return Promise.reject(new Error('429'));
        return Promise.resolve({ data: { items: [] } });
      }
      if (url === '/api/pods/pod-1/decision-cards') return Promise.resolve({ data: { items: [openReadOnly] } });
      if (url === '/api/pods/pod-1/hand-backs') return Promise.resolve(planRecord);
      return Promise.resolve({ data: {} });
    });
    jest.useFakeTimers();
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(await screen.findByTestId('decision-card-waiting')).toBeInTheDocument();
      for (const poll of [2, 3]) {
        // eslint-disable-next-line no-await-in-loop
        await act(async () => {
          jest.advanceTimersByTime(15_000);
          await Promise.resolve();
        });
        // eslint-disable-next-line no-await-in-loop
        await waitFor(() => expect(queueReads).toBe(poll));
        // eslint-disable-next-line no-await-in-loop
        await act(async () => { await Promise.resolve(); });
      }
      expect(screen.queryByTestId('decision-card-waiting')).not.toBeInTheDocument();
      expect(screen.getByText('Choose one of the following approaches in prose.')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  // A read covers the messages it asked about, not ones that loaded while it
  // was out.
  test('a message that loads while the reads are out is not covered by them', async () => {
    const older = {
      id: '41', pod_id: 'pod-1', user_id: 'agent-1',
      user: { username: 'sprint-impl', isBot: true },
      content: 'An older ask, in prose.',
      message_type: 'text', created_at: '2026-09-05T11:00:00.000Z',
    };
    const readOnly41 = {
      id: 'decision-41', kind: 'decision', podId: 'pod-1', messageId: '41', actorName: 'Sprint impl',
      title: 'Pick the older option', options: [{ label: 'Older A' }, { label: 'Older B' }], readOnly: true, waitingOn: ['Lily'],
    };
    let release = () => {};
    const held = new Promise((resolve) => { release = () => resolve({ data: { items: [] } }); });
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-queue' || url === '/api/activity/decision-waiting') return held;
      if (url === '/api/pods/pod-1/decision-cards') return Promise.resolve({ data: { items: [openReadOnly, readOnly41] } });
      if (url === '/api/pods/pod-1/hand-backs') return Promise.resolve(planRecord);
      return Promise.resolve({ data: {} });
    });
    const view = (messages) => (
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={{ ...detail, messages }} /></MemoryRouter>
      </AuthContext.Provider>
    );
    const { rerender } = render(view(detail.messages));
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith('/api/activity/decision-queue', expect.anything()));
    rerender(view([older, ...detail.messages]));
    await act(async () => { release(); await Promise.resolve(); });
    expect(await screen.findByTestId('decision-card-waiting')).toHaveTextContent('Waiting on Bea Ruiz and Dan to decide.');
    expect(screen.getByText('An older ask, in prose.')).toBeInTheDocument();
    expect(screen.getAllByTestId('decision-card-waiting')).toHaveLength(1);
  });

  // F709: someone who reads an agent DM through a pod they share with one of
  // its agents isn't in it. Their waiting read answers empty (the server's
  // F709 change), so the open card shows read-only.
  test('an agent-DM observer sees the open card read-only', async () => {
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue' || url === '/api/activity/decision-waiting'
        || url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/pods/pod-1/decision-cards') return Promise.resolve({ data: { items: [openReadOnly] } });
      if (url === '/api/pods/pod-1/hand-backs') return Promise.resolve(planRecord);
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter>
          <V2Thread detail={{
            ...detail,
            pod: { ...detail.pod, type: 'agent-dm' },
            members: [{ _id: 'agent-1', username: 'sprint-impl', isBot: true }, { _id: 'agent-2', username: 'critic', isBot: true }],
          }}
          />
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    const card = await screen.findByTestId('decision-card');
    expect(within(card).getByTestId('decision-card-waiting')).toHaveTextContent('Waiting on Bea Ruiz and Dan to decide.');
    expect(within(card).queryByRole('button')).toBeNull();
  });

  // F709 next to F655: the owner's card from decision-waiting (disabled
  // choices, the owner's close) wins over the read-only copy of the same card
  // that the pod-wide open-card read also returns.
  test('an owner\'s waiting card wins over the read-only copy of the same card', async () => {
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-waiting') return Promise.resolve({ data: { items: [waitingCard], hasMore: false } });
      if (url === '/api/pods/pod-1/decision-cards') {
        const { viewerMayRule, viewerReason, viewerIsOwner, ...card } = waitingCard;
        return Promise.resolve({ data: { items: [{ ...card, readOnly: true, waitingOn: ['Bea'] }] } });
      }
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    const card = await screen.findByTestId('decision-card');
    expect(await within(card).findByRole('button', { name: 'Close card' })).toBeEnabled();
    expect(within(card).getByRole('button', { name: 'Merge' })).toBeDisabled();
    expect(within(card).queryByTestId('decision-card-waiting')).toBeNull();
    expect(screen.getAllByTestId('decision-card')).toHaveLength(1);
  });

  // The two reads are separate facts: a failed queue read never discards a
  // waiting card that was read, and a failed waiting read never drops the one
  // already shown (and with it the owner's close).
  test('a waiting card shows even when the queue read fails', async () => {
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.reject(new Error('429'));
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-waiting') return Promise.resolve({ data: { items: [waitingCard], hasMore: false } });
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByTestId('decision-card')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close card' })).toBeEnabled();
  });

  test('a waiting card stays when a later waiting read fails, and goes when a later one succeeds without it', async () => {
    let waitingReads = 0;
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-waiting') {
        waitingReads += 1;
        if (waitingReads === 1) return Promise.resolve({ data: { items: [waitingCard], hasMore: false } });
        if (waitingReads === 2) return Promise.reject(new Error('500'));
        return Promise.resolve({ data: { items: [], hasMore: false } });
      }
      return Promise.resolve({ data: {} });
    });
    jest.useFakeTimers();
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(await screen.findByTestId('decision-card')).toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(waitingReads).toBe(2));
      expect(screen.getByTestId('decision-card')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Close card' })).toBeEnabled();
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(waitingReads).toBe(3));
      await waitFor(() => expect(screen.queryByTestId('decision-card')).not.toBeInTheDocument());
    } finally {
      jest.useRealTimers();
    }
  });

  // The teammate joins, the owner's ruling is refused, and the teammate leaves
  // before the next poll, so every read says the owner may rule. The next read
  // still began after the refusal, so it clears it.
  test('a refused ruling clears on the next poll that lets the owner rule, with no false read between', async () => {
    const ownCard = { ...waitingCard, viewerMayRule: true, viewerReason: undefined };
    let queueReads = 0;
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') {
        queueReads += 1;
        return Promise.resolve({ data: { items: [ownCard], hasMore: false } });
      }
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-waiting') return Promise.resolve({ data: { items: [], hasMore: false } });
      return Promise.resolve({ data: {} });
    });
    mockPost.mockRejectedValueOnce({ response: { status: 403, data: { code: 'owner_cannot_rule' } } });
    jest.useFakeTimers();
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      const merge = await screen.findByRole('button', { name: 'Merge' });
      expect(merge).toBeEnabled();
      await act(async () => { fireEvent.click(merge); });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled());
      const before = queueReads;
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(queueReads).toBeGreaterThan(before));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Merge' })).toBeEnabled());
      expect(screen.queryByText(/so someone else in the pod rules it/)).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  // Polls overlap when a read is slow, and can land out of order. Here a read
  // that began before the refusal is still out while two newer ones land:
  // one says the owner may not rule, the next that they may. When the old read
  // lands last it is stale, so it changes nothing and the card stays live.
  test('a read that began before a newer one already shown is dropped when it lands', async () => {
    const mayRule = { ...waitingCard, viewerMayRule: true, viewerReason: undefined };
    let queueReads = 0;
    let answerSlowRead;
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') {
        queueReads += 1;
        if (queueReads === 2) return new Promise((resolve) => { answerSlowRead = resolve; });
        const item = queueReads === 3 ? waitingCard : mayRule;
        return Promise.resolve({ data: { items: [item], hasMore: false } });
      }
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-waiting') return Promise.resolve({ data: { items: [], hasMore: false } });
      return Promise.resolve({ data: {} });
    });
    mockPost.mockRejectedValueOnce({ response: { status: 403, data: { code: 'owner_cannot_rule' } } });
    jest.useFakeTimers();
    const nextPoll = async (reads) => {
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(queueReads).toBe(reads));
    };
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(await screen.findByRole('button', { name: 'Merge' })).toBeEnabled();
      await nextPoll(2);
      // The ruling is refused while the second read is still out.
      await act(async () => { jest.advanceTimersByTime(1000); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Merge' })); });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled());
      await nextPoll(3);
      expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled();
      await nextPoll(4);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Merge' })).toBeEnabled());
      await act(async () => { answerSlowRead({ data: { items: [mayRule], hasMore: false } }); });
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByRole('button', { name: 'Merge' })).toBeEnabled();
      expect(screen.queryByText(/so someone else in the pod rules it/)).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  // A slow hand-back read overlaps the next poll. Each read still applies when
  // its records land, in order: a read is dropped only for a newer one that
  // has already applied, never for one still out.
  test('reads whose hand-back records land after the next poll still apply, in order', async () => {
    let queueReads = 0;
    const answerHandBacks = [];
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') {
        queueReads += 1;
        return Promise.resolve({ data: { items: [{
          id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
          actorName: 'claude', title: `Plan v${queueReads}`,
          options: [{ label: 'Accept' }, { label: 'Refuse' }],
          subject: { type: 'hand_back', id: 'hb-1', stage: 'plan' },
        }] } });
      }
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/pods/pod-1/hand-backs') return new Promise((resolve) => { answerHandBacks.push(resolve); });
      return Promise.resolve({ data: {} });
    });
    const record = (n) => ({ data: {
      handBacks: [{ id: 'hb-1', status: 'plan_sent', asked: { text: 'Fix it', provenance: 'task' }, plan: { text: `Plan text ${n}` } }],
      people: {},
    } });
    jest.useFakeTimers();
    const nextPoll = async (reads) => {
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      await waitFor(() => expect(answerHandBacks).toHaveLength(reads));
    };
    try {
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
        </AuthContext.Provider>,
      );
      await waitFor(() => expect(answerHandBacks).toHaveLength(1));
      await nextPoll(2);
      await act(async () => { answerHandBacks[0](record(1)); });
      expect(await screen.findByText('Plan v1')).toBeInTheDocument();
      await nextPoll(3);
      await act(async () => { answerHandBacks[1](record(2)); });
      expect(await screen.findByText('Plan v2')).toBeInTheDocument();
      await act(async () => { answerHandBacks[2](record(3)); });
      expect(await screen.findByText('Plan v3')).toBeInTheDocument();
      expect(screen.getByText('Plan text 3')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  test('the owner sees their own agent\'s approval card from decision-waiting, options disabled', async () => {
    mockGet.mockImplementation((url) => {
      if (url === '/api/activity/decision-queue') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
      if (url === '/api/activity/decision-waiting') {
        return Promise.resolve({ data: { items: [{
          id: 'decision-42', kind: 'decision', podId: 'pod-1', messageId: '42',
          actorName: 'claude', title: 'Plan: fix the flaky login test',
          options: [{ label: 'Accept' }, { label: 'Refuse' }],
          allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
          subject: { type: 'hand_back', id: 'hb-1', stage: 'plan' },
          viewerMayRule: false, viewerReason: 'owner',
        }], hasMore: false } });
      }
      if (url === '/api/pods/pod-1/hand-backs') {
        return Promise.resolve({ data: {
          handBacks: [{ id: 'hb-1', status: 'plan_sent', asked: { text: 'Fix it', provenance: 'owner' }, plan: { text: 'Pin the clock.' } }],
          people: {},
        } });
      }
      return Promise.resolve({ data: {} });
    });
    render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByTestId('decision-card')).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledWith('/api/activity/decision-waiting', expect.objectContaining({
      params: { podId: 'pod-1', limit: 50, offset: 0, messageIds: '42' },
    }));
    expect(await screen.findByText('Pin the clock.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled();
    expect(screen.getByText(/so someone else in the pod rules it/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Your reason (required)')).not.toBeInTheDocument();
  });
});

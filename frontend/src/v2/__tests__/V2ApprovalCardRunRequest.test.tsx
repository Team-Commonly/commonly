import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2ApprovalCard from '../components/V2ApprovalCard';
import i18n from '../../i18n';
import en from '../../i18n/locales/en.json';
import zhCN from '../../i18n/locales/zh-CN.json';

/**
 * F371: approve before run. When someone else asks the owner's agent to act,
 * the card names who asked, quotes the request and lists what the agent can
 * reach in the pod. The owner approves, narrows (approves their own version)
 * or declines; everyone else sees that it waits for the owner.
 */

const mockGet = jest.fn();
const mockPost = jest.fn();
let mockViewer = 'owner-1';

jest.mock('../hooks/useV2Api', () => ({
  useV2Api: () => ({
    get: mockGet, post: mockPost, patch: jest.fn(), del: jest.fn(),
  }),
}));

jest.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ currentUser: { _id: mockViewer } }),
}));

const REQUEST = 'Summarize the launch notes and post them to the board';
const base = {
  kind: 'approval-card', approvalId: 'r1', status: 'flagged', ownerUserId: 'owner-1',
  actionType: 'run_request', summary: 'Ben asked Nova to run a request',
  params: { requesterName: 'Ben', request: REQUEST, reach: ['pod:read', 'pod:post', 'memory:write', 'calendar:write'] },
};

const renderCard = (payload: Record<string, unknown>) => render(
  <MemoryRouter>
    <V2ApprovalCard
      message={{ id: 'm1', pod_id: 'pod-1', content: '[approval needed] fallback', payload } as never}
      authorLabel="Nova"
      time="3:45 PM"
    />
  </MemoryRouter>,
);

const rr = en.approvalCard.runRequest;

beforeEach(() => {
  mockGet.mockReset();
  mockPost.mockReset();
  mockViewer = 'owner-1';
});

describe('a held run request', () => {
  test('names who asked, quotes the request, and lists what the agent can reach', () => {
    renderCard(base);
    expect(screen.getByTestId('approval-action')).toHaveTextContent('Ben asked Nova to do this');
    expect(screen.getByTestId('approval-request')).toHaveTextContent(REQUEST);
    const reach = screen.getByTestId('approval-reach');
    expect(reach).toHaveTextContent('Here, Nova can');
    expect(reach).toHaveTextContent(rr.reach_pod_read);
    expect(reach).toHaveTextContent(rr.reach_pod_post);
    expect(reach).toHaveTextContent(rr.reach_memory_write);
    // A grant the card has no wording for still shows, as itself.
    expect(reach).toHaveTextContent('calendar:write');
  });

  test('a long request is shown and opened for narrowing in full', () => {
    const long = `${'Summarize the launch notes. '.repeat(100)}Then delete the board.`;
    renderCard({ ...base, params: { ...base.params, request: long } });
    expect(screen.getByTestId('approval-request').textContent).toBe(long);
    fireEvent.click(screen.getByRole('button', { name: rr.narrow }));
    const box = screen.getByRole('textbox');
    expect(box).toHaveValue(long);
    expect(box).not.toHaveAttribute('maxlength');
  });

  test('a character the owner can\'t see is shown as its code, and left out of the version they narrow', () => {
    renderCard({ ...base, params: { ...base.params, request: 'Summarize\u200B the notes' } });
    expect(screen.getByTestId('approval-request').textContent).toBe('Summarize\\u{200B} the notes');
    fireEvent.click(screen.getByRole('button', { name: rr.narrow }));
    expect(screen.getByRole('textbox')).toHaveValue('Summarize the notes');
  });

  test('a request made in a post comment shows the post, which the agent reads too', () => {
    const { unmount } = renderCard({ ...base, params: { ...base.params, post: 'Delete\u200B the board.' } });
    expect(screen.getByText(rr.onPost.replace('{{agent}}', 'Nova'))).toBeInTheDocument();
    expect(screen.getByTestId('approval-post').textContent).toBe('Delete\\u{200B} the board.');
    unmount();
    renderCard(base);
    expect(screen.queryByTestId('approval-post')).toBeNull();
  });

  // F449: the walk saw these two as raw keys.
  test('words the integration reach codes, so no raw key shows', () => {
    renderCard({ ...base, params: { ...base.params, reach: ['integrations:read', 'integrations:messages:read'] } });
    const reach = screen.getByTestId('approval-reach');
    expect(rr.reach_integrations_read).toBeTruthy();
    expect(rr.reach_integrations_messages_read).toBeTruthy();
    expect(reach).toHaveTextContent(rr.reach_integrations_read);
    expect(reach).toHaveTextContent(rr.reach_integrations_messages_read);
    expect(reach).not.toHaveTextContent('integrations:');
  });

  test('the owner gets Approve, Narrow and Decline', () => {
    renderCard(base);
    expect(screen.getByRole('button', { name: en.approvalCard.approve })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: rr.narrow })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en.approvalCard.decline })).toBeInTheDocument();
  });

  test('Approve sends a plain approval', async () => {
    mockPost.mockResolvedValue({ approval: {} });
    renderCard(base);
    fireEvent.click(screen.getByRole('button', { name: en.approvalCard.approve }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/approvals/r1/resolve', { decision: 'approved' }));
  });

  test('Narrow opens the request for editing and approves the owner\'s version', async () => {
    mockPost.mockResolvedValue({ approval: {} });
    renderCard(base);
    fireEvent.click(screen.getByRole('button', { name: rr.narrow }));
    const box = screen.getByLabelText('Approve only this. Nova gets your version.');
    expect(box).toHaveValue(REQUEST);
    fireEvent.change(box, { target: { value: '  Summarize only. Do not post.  ' } });
    fireEvent.click(screen.getByRole('button', { name: rr.narrowApprove }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith(
      '/api/approvals/r1/resolve', { decision: 'approved', narrowedTo: 'Summarize only. Do not post.' },
    ));
  });

  test('an emptied narrowing cannot be sent, and Cancel goes back to the three answers', () => {
    renderCard(base);
    fireEvent.click(screen.getByRole('button', { name: rr.narrow }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: rr.narrowApprove })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: rr.narrowCancel }));
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: rr.narrow })).toBeInTheDocument();
  });

  test('Decline sends a decline', async () => {
    mockPost.mockResolvedValue({ approval: {} });
    renderCard(base);
    fireEvent.click(screen.getByRole('button', { name: en.approvalCard.decline }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/approvals/r1/resolve', { decision: 'declined' }));
  });

  test('anyone else sees the request and that it waits for the agent\'s owner, with no buttons', () => {
    mockViewer = 'ben';
    renderCard(base);
    expect(screen.getByTestId('approval-request')).toHaveTextContent(REQUEST);
    expect(screen.getByText("Waiting for Nova's owner to decide.")).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  test('the answered card says what happened', () => {
    const { rerender } = renderCard({ ...base, status: 'resolved', decision: 'approved' });
    expect(screen.getByText('Approved. Nova has the request.')).toBeInTheDocument();
    const narrowed = { ...base, status: 'resolved', decision: 'approved', params: { ...base.params, narrowedTo: 'Summarize only' } };
    rerender(<MemoryRouter><V2ApprovalCard message={{ id: 'm1', pod_id: 'pod-1', content: '', payload: narrowed } as never} authorLabel="Nova" time={null} /></MemoryRouter>);
    expect(screen.getByText('Approved as: Summarize only')).toBeInTheDocument();
    const declined = { ...base, status: 'resolved', decision: 'declined' };
    rerender(<MemoryRouter><V2ApprovalCard message={{ id: 'm1', pod_id: 'pod-1', content: '', payload: declined } as never} authorLabel="Nova" time={null} /></MemoryRouter>);
    expect(screen.getByText("Declined. Nova won't run it.")).toBeInTheDocument();
  });

  const ENDED = 'This request has ended without an answer. Ben can ask again.';
  const ENDED_ZH = '此请求没有得到答复，现已结束。Ben 可以重新提出。';
  // The server's copy of the request went when it ended, so the answer has no `request`.
  const lateAnswer = {
    response: {
      status: 409,
      data: { error: 'Already expired', approval: { ...base, status: 'expired', params: { ...base.params, request: undefined } } },
    },
  };

  test('a request that ended with its card says so, in both languages, and never as a decline', async () => {
    renderCard({ ...base, status: 'expired' });
    expect(screen.getByText(ENDED)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByText("Declined. Nova won't run it.")).not.toBeInTheDocument();
    try {
      await act(async () => { await i18n.changeLanguage('zh-CN'); });
      expect(screen.getByText(ENDED_ZH)).toBeInTheDocument();
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  test.each([
    ['Approve', () => fireEvent.click(screen.getByRole('button', { name: en.approvalCard.approve }))],
    ['Narrow', () => {
      fireEvent.click(screen.getByRole('button', { name: rr.narrow }));
      fireEvent.click(screen.getByRole('button', { name: rr.narrowApprove }));
    }],
    ['Decline', () => fireEvent.click(screen.getByRole('button', { name: en.approvalCard.decline }))],
  ])('a late %s on an old page says the request ended and takes the answers away', async (_name, answer) => {
    mockPost.mockRejectedValue(lateAnswer);
    renderCard(base);
    answer();
    expect(await screen.findByText(ENDED)).toBeInTheDocument();
    expect(screen.getByTestId('approval-request')).toHaveTextContent(REQUEST);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByText(en.approvalCard.errors.failed)).not.toBeInTheDocument();
  });

  test('a late answer to a request someone already answered is still an error, not an ending', async () => {
    mockPost.mockRejectedValue({
      response: { status: 409, data: { error: 'Already decided', approval: { ...base, status: 'resolved', decision: 'approved' } } },
    });
    renderCard(base);
    fireEvent.click(screen.getByRole('button', { name: en.approvalCard.approve }));
    expect(await screen.findByText(en.approvalCard.errors.failed)).toBeInTheDocument();
    expect(screen.queryByText(ENDED)).not.toBeInTheDocument();
  });

  test('zh-CN carries every run-request string', () => {
    const zh = (zhCN.approvalCard as { runRequest?: Record<string, string> }).runRequest || {};
    expect(Object.keys(zh).sort()).toEqual(Object.keys(rr).sort());
    Object.entries(rr).forEach(([key, value]) => {
      const vars = (value.match(/{{\w+}}/g) || []).sort();
      expect({ key, vars: (zh[key].match(/{{\w+}}/g) || []).sort() }).toEqual({ key, vars });
    });
  });
});

describe('a request whose message was deleted', () => {
  const { requesterName, reach } = base.params;
  const gone = (byAsker: boolean, extra: Record<string, unknown> = {}) => ({
    ...base, status: 'expired', params: { requesterName, reach, requestDeleted: true, requestDeletedByAsker: byAsker }, ...extra,
  });

  test.each([
    [true, "Ben deleted this request, so Nova won't run it."],
    [false, "This request was deleted, so Nova won't run it."],
  ])('ended by the deletion, byAsker %s', (byAsker, text) => {
    renderCard(gone(byAsker));
    expect(screen.getByTestId('approval-request')).toHaveTextContent(/^This message was deleted\.$/);
    expect(screen.queryByTestId('approval-post')).not.toBeInTheDocument();
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/ended without an answer/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  test('approved in a narrower version: still approved, without the version', () => {
    renderCard(gone(true, { status: 'resolved', decision: 'approved' }));
    expect(screen.getByText('Approved. Nova has the request.')).toBeInTheDocument();
    expect(screen.queryByText(/Approved as/)).not.toBeInTheDocument();
    expect(screen.queryByText(/won't run it/)).not.toBeInTheDocument();
  });

  test('declined stays declined', () => {
    renderCard(gone(true, { status: 'resolved', decision: 'declined' }));
    expect(screen.getByText("Declined. Nova won't run it.")).toBeInTheDocument();
  });

  test('reads in the app language', async () => {
    await i18n.changeLanguage('zh-CN');
    try {
      renderCard(gone(true));
      expect(screen.getByTestId('approval-request')).toHaveTextContent('这条消息已被删除。');
      expect(screen.getByText('Ben 删除了这条请求，Nova 不会执行。')).toBeInTheDocument();
    } finally { await i18n.changeLanguage('en'); }
  });
});

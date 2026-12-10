import React from 'react';
import {
  act, fireEvent, render, screen, waitFor, within,
} from '@testing-library/react';
import V2HandOverBody, { V2AgentHandOverRow } from '../components/V2HandOver';
import { appDateLocale } from '../utils/appLocale';
import i18n, { i18nReady } from '../../i18n';

// F659: the owner hands an agent or a pod to someone, who becomes the owner
// once they accept. Only the owner can read the options; anyone else sees
// nothing. One offer waits at a time, and the owner can take it back.

jest.mock('../../utils/axiosConfig', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

const client = (jest.requireMock('../../utils/axiosConfig') as {
  default: { get: jest.Mock; post: jest.Mock };
}).default;

const BEN = { id: 'u-ben', name: 'Ben Ito', username: 'ben' };
const CY = { id: 'u-cy', name: 'Cy', username: 'cy' };
// Local noon, so the calendar day is the same in every time zone the tests run in.
const EXPIRES = new Date(2026, 11, 14, 12, 0, 0);
const PENDING = { id: 'x-1', to: { id: BEN.id, name: BEN.name }, expiresAt: EXPIRES.toISOString() };
// The same call the component makes, so the host's locale data can't split them.
// The component's own locale rule: Chinese is zh-CN, English the host default.
const dayIn = (language: string) => EXPIRES.toLocaleDateString(appDateLocale(language), { month: 'short', day: 'numeric' });
const agentTarget = { kind: 'agent' as const, agentName: 'claude', instanceId: 'default', label: 'Scout' };
const podTarget = { kind: 'pod' as const, podId: 'pod-1', label: 'Launch' };
const refusal = (status: number, error?: string) => Object.assign(new Error('refused'), {
  response: { status, data: error ? { error } : {} },
});

describe('handing an agent or a pod to someone (F659)', () => {
  beforeAll(async () => {
    await i18nReady;
    await i18n.changeLanguage('en');
  });
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('the owner picks someone, confirms, and then sees the offer waiting with a way to take it back', async () => {
    client.get
      .mockResolvedValueOnce({ data: { candidates: [BEN, CY], pending: null } })
      .mockResolvedValueOnce({ data: { candidates: [BEN, CY], pending: PENDING } })
      .mockResolvedValueOnce({ data: { candidates: [BEN, CY], pending: null } });
    client.post.mockResolvedValue({ data: {} });
    render(<V2HandOverBody target={agentTarget} />);
    const who = await screen.findByLabelText('Who gets it') as HTMLSelectElement;
    expect(client.get).toHaveBeenCalledWith('/api/ownership-transfers/options', {
      params: { kind: 'agent', agentName: 'claude', instanceId: 'default' },
    });
    expect(screen.getByText("Choose someone who's in every pod it's in. Its DMs don't count. They become its owner once they accept.")).toBeInTheDocument();
    fireEvent.change(who, { target: { value: CY.id } });
    fireEvent.click(screen.getByRole('button', { name: 'Offer it' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Hand Scout to Cy? Once they accept, it runs on their account. If it runs on your computer, it stops until they connect it from theirs.');
    expect(dialog).toHaveTextContent('It loses your connectors and keys, and its DMs end, except the ones with Cy. Its memory goes with it, including what it saved before pods had memory. What it has saved since then, in your DM with it or outside any pod, is deleted.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Offer it' }));
    await waitFor(() => expect(client.post).toHaveBeenCalledWith('/api/ownership-transfers', {
      kind: 'agent', agentName: 'claude', instanceId: 'default', toUserId: CY.id,
    }));
    expect(await screen.findByTestId('hand-over-waiting')).toHaveTextContent(`Waiting for Ben Ito to accept. The offer expires on ${dayIn('en')}.`);
    fireEvent.click(screen.getByRole('button', { name: 'Take it back' }));
    await waitFor(() => expect(client.post).toHaveBeenCalledWith('/api/ownership-transfers/x-1/cancel'));
    expect(await screen.findByLabelText('Who gets it')).toBeInTheDocument();
  });

  test('cancelling the confirm sends nothing', async () => {
    client.get.mockResolvedValue({ data: { candidates: [BEN], pending: null } });
    render(<V2HandOverBody target={podTarget} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Offer it' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Hand Launch to Ben Ito? Once they accept, they can remove members, change its settings and delete it.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(client.post).not.toHaveBeenCalled();
    expect(client.get).toHaveBeenCalledWith('/api/ownership-transfers/options', { params: { kind: 'pod', podId: 'pod-1' } });
  });

  test('anyone but the owner sees nothing, and the agent row stays hidden', async () => {
    client.get.mockRejectedValue(refusal(403, 'not_owner'));
    const { container } = render(
      <V2AgentHandOverRow agentName="claude" instanceId="default" label="Scout" icon={null} chev={null} />,
    );
    await waitFor(() => expect(client.get).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    // A closed <details> reads as not visible either way, so check the attribute.
    expect(screen.getByTestId('agent-hand-over')).toHaveAttribute('hidden');
    expect(container.querySelector('[data-testid="hand-over"]')).toBeNull();
  });

  test('an owner who stops being the owner sees the agent row hide on the next read', async () => {
    client.get
      .mockResolvedValueOnce({ data: { candidates: [BEN], pending: null } })
      .mockRejectedValueOnce(refusal(403, 'not_owner'));
    const row = (refreshKey: number) => (
      <V2AgentHandOverRow agentName="claude" instanceId="default" label="Scout" icon={null} chev={null} refreshKey={refreshKey} />
    );
    const { rerender } = render(row(0));
    // The server said they own it: the row shows.
    await waitFor(() => expect(screen.getByTestId('agent-hand-over')).not.toHaveAttribute('hidden'));
    // The page rereads after its pods changed, and the agent is someone else's now.
    rerender(row(1));
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('agent-hand-over')).toHaveAttribute('hidden'));
  });

  test('a failed read hides the agent row too: it shows only when the server said you own it', async () => {
    client.get.mockRejectedValue(refusal(500));
    render(<V2AgentHandOverRow agentName="claude" instanceId="default" label="Scout" icon={null} chev={null} />);
    await waitFor(() => expect(client.get).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    // A closed <details> reads as not visible either way, so check the attribute.
    expect(screen.getByTestId('agent-hand-over')).toHaveAttribute('hidden');
  });

  test('taking back an offer that already ended says nothing and shows what\'s true', async () => {
    client.get
      .mockResolvedValueOnce({ data: { candidates: [BEN], pending: PENDING } })
      .mockResolvedValueOnce({ data: { candidates: [BEN], pending: null } });
    client.post.mockRejectedValueOnce(refusal(409, 'transfer_closed'));
    render(<V2HandOverBody target={podTarget} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Take it back' }));
    expect(await screen.findByLabelText('Who gets it')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('the owner sees the agent row', async () => {
    client.get.mockResolvedValue({ data: { candidates: [BEN], pending: null } });
    render(<V2AgentHandOverRow agentName="claude" instanceId="default" label="Scout" icon={null} chev={null} />);
    await screen.findByTestId('hand-over');
    expect(screen.getByTestId('agent-hand-over')).not.toHaveAttribute('hidden');
    expect(screen.getByText('Hand it to someone')).toBeInTheDocument();
  });

  test('it says why it can\'t move, or that nobody can take it', async () => {
    client.get.mockResolvedValueOnce({ data: { candidates: [BEN], blocked: 'another_installer', pending: null } });
    const { unmount } = render(<V2HandOverBody target={agentTarget} />);
    expect(await screen.findByTestId('hand-over-blocked')).toHaveTextContent("Someone else added it to a pod too, so it can't change hands until they remove it.");
    expect(screen.queryByLabelText('Who gets it')).toBeNull();
    unmount();
    client.get.mockResolvedValueOnce({ data: { candidates: [], pending: null } });
    render(<V2HandOverBody target={agentTarget} />);
    expect(await screen.findByTestId('hand-over-nobody')).toHaveTextContent("Nobody else is in every pod it's in yet. Its DMs don't count.");
  });

  test('an owner who left one of its pods is told why, in English and Chinese, with nobody to pick', async () => {
    client.get.mockResolvedValue({ data: { candidates: [], blocked: 'owner_not_in_every_pod', pending: null } });
    const { unmount } = render(<V2HandOverBody target={agentTarget} />);
    expect(await screen.findByTestId('hand-over-blocked')).toHaveTextContent("It's in a pod you've left, so you can't hand it over.");
    expect(screen.queryByLabelText('Who gets it')).toBeNull();
    unmount();
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    try {
      render(<V2HandOverBody target={agentTarget} />);
      expect(await screen.findByTestId('hand-over-blocked')).toHaveTextContent('它在一个你已经退出的 Pod 里，所以没法转交。');
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  test('an offer an admin started for the owner says it waits without naming who it\'s for, in English and Chinese, and can be taken back', async () => {
    const hidden = { ...PENDING, to: null };
    client.get.mockResolvedValue({ data: { candidates: [], blocked: 'owner_not_in_every_pod', pending: hidden } });
    const { unmount } = render(<V2HandOverBody target={agentTarget} />);
    expect(await screen.findByTestId('hand-over-waiting')).toHaveTextContent(`Waiting for someone to accept. The offer expires on ${dayIn('en')}.`);
    expect(screen.getByRole('button', { name: 'Take it back' })).toBeTruthy();
    unmount();
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    try {
      render(<V2HandOverBody target={agentTarget} />);
      expect(await screen.findByTestId('hand-over-waiting')).toHaveTextContent(`正在等对方接受，这次转交 ${dayIn('zh-CN')}到期。`);
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  test('an offer refused because the owner left one of its pods says so', async () => {
    client.get.mockResolvedValue({ data: { candidates: [BEN], pending: null } });
    client.post.mockRejectedValueOnce(refusal(409, 'owner_not_in_every_pod'));
    render(<V2HandOverBody target={agentTarget} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Offer it' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Offer it' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("It's in a pod you've left, so you can't hand it over.");
  });

  test('a refused offer says what to do', async () => {
    client.get.mockResolvedValue({ data: { candidates: [BEN], pending: null } });
    client.post.mockRejectedValueOnce(refusal(409, 'recipient_not_in_every_pod'));
    render(<V2HandOverBody target={agentTarget} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Offer it' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Offer it' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("They need to be in every pod it's in first. Its DMs don't count.");
  });

  test('a failed reread after an offer keeps a retry the owner can press, outside the hidden row', async () => {
    client.get
      .mockResolvedValueOnce({ data: { candidates: [BEN], pending: null } })
      .mockRejectedValueOnce(refusal(500))
      .mockResolvedValueOnce({ data: { candidates: [BEN], pending: PENDING } });
    client.post.mockResolvedValue({ data: {} });
    render(<V2AgentHandOverRow agentName="claude" instanceId="default" label="Scout" icon={null} chev={null} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Offer it' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Offer it' }));
    await waitFor(() => expect(client.post).toHaveBeenCalled());
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load this.");
    expect(screen.getByTestId('agent-hand-over')).not.toHaveAttribute('hidden');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('hand-over-waiting')).toBeInTheDocument();
    expect(client.get).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button', { name: 'Take it back' })).toBeInTheDocument();
  });

  test('an offer refused because the person left a pod rereads who qualifies', async () => {
    client.get
      .mockResolvedValueOnce({ data: { candidates: [BEN, CY], pending: null } })
      .mockResolvedValueOnce({ data: { candidates: [BEN], pending: null } });
    client.post.mockRejectedValueOnce(refusal(409, 'recipient_not_in_every_pod'));
    render(<V2HandOverBody target={agentTarget} />);
    const who = await screen.findByLabelText('Who gets it');
    fireEvent.change(who, { target: { value: CY.id } });
    fireEvent.click(screen.getByRole('button', { name: 'Offer it' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Offer it' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("They need to be in every pod it's in first. Its DMs don't count.");
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(
      within(screen.getByLabelText('Who gets it')).getAllByRole('option').map((option) => option.textContent),
    ).toEqual(['Ben Ito']));
  });

  test('taking back an offer the recipient has accepted says why it can\'t be', async () => {
    client.get.mockResolvedValue({ data: { candidates: [BEN], pending: PENDING } });
    client.post.mockRejectedValueOnce(refusal(409, 'accept_in_progress'));
    render(<V2HandOverBody target={agentTarget} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Take it back' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("They've accepted it, so it can't be taken back. It's still being finished.");
  });

  test('a changed refreshKey rereads the options', async () => {
    client.get.mockResolvedValue({ data: { candidates: [BEN], pending: null } });
    const { rerender } = render(<V2HandOverBody target={agentTarget} refreshKey={0} />);
    await screen.findByLabelText('Who gets it');
    rerender(<V2HandOverBody target={agentTarget} refreshKey={1} />);
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
  });

  test('a failed read offers a retry', async () => {
    client.get.mockRejectedValueOnce(refusal(500)).mockResolvedValueOnce({ data: { candidates: [BEN], pending: null } });
    render(<V2HandOverBody target={podTarget} />);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load this.");
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText('Who gets it')).toBeInTheDocument();
  });

  test('in Chinese, the waiting line and its date read in Chinese', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    try {
      client.get.mockResolvedValue({ data: { candidates: [BEN], pending: PENDING } });
      render(<V2HandOverBody target={podTarget} />);
      expect(await screen.findByTestId('hand-over-waiting')).toHaveTextContent(`正在等 Ben Ito 接受，这次转交 ${dayIn('zh-CN')}到期。`);
      expect(screen.getByRole('button', { name: '撤回' })).toBeInTheDocument();
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  describe('an admin reassigning an agent whose owner is away (F788)', () => {
    const row = () => (
      <V2AgentHandOverRow agentName="claude" instanceId="default" label="Scout" icon={null} chev={null} />
    );

    test('the admin row hides again when a reread is refused, as when the owner is back', async () => {
      client.get
        .mockResolvedValueOnce({ data: { candidates: [BEN], pending: null, asAdmin: true } })
        .mockRejectedValueOnce(refusal(403, 'not_owner'));
      const rowAt = (refreshKey: number) => (
        <V2AgentHandOverRow agentName="claude" instanceId="default" label="Scout" icon={null} chev={null} refreshKey={refreshKey} />
      );
      const { rerender } = render(rowAt(0));
      await waitFor(() => expect(screen.getByTestId('agent-hand-over')).not.toHaveAttribute('hidden'));
      expect(screen.getByText('Reassign its owner')).toBeInTheDocument();
      // The page rereads, and the server no longer lets this admin reassign it.
      rerender(rowAt(1));
      await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByTestId('agent-hand-over')).toHaveAttribute('hidden'));
      expect(screen.queryByText('Reassign its owner')).toBeNull();
      expect(screen.queryByTestId('hand-over')).toBeNull();
    });

    test('the row, its intro and its confirm speak to the admin, and the offer goes through the same call', async () => {
      client.get.mockResolvedValue({ data: { candidates: [BEN, CY], pending: null, asAdmin: true } });
      client.post.mockResolvedValue({ data: {} });
      render(row());
      await screen.findByTestId('hand-over');
      expect(screen.getByTestId('agent-hand-over')).not.toHaveAttribute('hidden');
      expect(screen.getByText('Reassign its owner')).toBeInTheDocument();
      expect(screen.queryByText('Hand it to someone')).toBeNull();
      expect(screen.getByText("Its owner has left, so an admin can reassign it. Choose someone who's in every pod it's in. Its DMs don't count. They become its owner once they accept.")).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Who gets it'), { target: { value: CY.id } });
      fireEvent.click(screen.getByRole('button', { name: 'Offer it' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent("Hand Scout to Cy? Once they accept, it runs on their account. If it runs on its owner's computer, it stops until they connect it from theirs.");
      expect(dialog).toHaveTextContent("It loses its owner's connectors and keys, and its DMs end, except the ones with Cy. Its memory goes with it, including what it saved before pods had memory. What it has saved since then, in its owner's DM with it or outside any pod, is deleted.");
      expect(dialog).not.toHaveTextContent('your');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Offer it' }));
      await waitFor(() => expect(client.post).toHaveBeenCalledWith('/api/ownership-transfers', {
        kind: 'agent', agentName: 'claude', instanceId: 'default', toUserId: CY.id,
      }));
    });

    test('in Chinese, the admin row, intro and confirm read in Chinese', async () => {
      client.get.mockResolvedValue({ data: { candidates: [BEN], pending: null, asAdmin: true } });
      await act(async () => { await i18n.changeLanguage('zh-CN'); });
      try {
        render(row());
        await screen.findByTestId('hand-over');
        expect(screen.getByText('重新指定所有者')).toBeInTheDocument();
        expect(screen.getByText('它的所有者已经离开，管理员可以把它转交给别人。选一位已加入它所在的每个 Pod 的人（它的私信不算）。对方接受后，就成了它的所有者。')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: '发起转交' }));
        const dialog = await screen.findByRole('alertdialog');
        expect(dialog).toHaveTextContent('如果它在所有者的电脑上运行');
        expect(dialog).toHaveTextContent('它不能再用所有者的连接器和密钥。');
        expect(dialog).not.toHaveTextContent('你的');
      } finally {
        await act(async () => { await i18n.changeLanguage('en'); });
      }
    });

    test('the owner\'s options keep the owner\'s wording', async () => {
      client.get.mockResolvedValue({ data: { candidates: [BEN], pending: null } });
      render(row());
      await screen.findByTestId('hand-over');
      expect(screen.getByText('Hand it to someone')).toBeInTheDocument();
      expect(screen.queryByText('Reassign its owner')).toBeNull();
      expect(screen.getByText("Choose someone who's in every pod it's in. Its DMs don't count. They become its owner once they accept.")).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Offer it' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent('If it runs on your computer');
      expect(dialog).toHaveTextContent('It loses your connectors and keys');
    });
  });
});

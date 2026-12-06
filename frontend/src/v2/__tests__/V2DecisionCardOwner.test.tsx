/**
 * F655: nobody approves their own agent's work. On an approval card of the
 * viewer's own agent the server sends `viewerMayRule: false` with
 * `viewerReason: 'owner'`; the card shows its options disabled and a line
 * saying it waits on a teammate, and offers the owner a close.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18n from '../../i18n';
import V2DecisionCard from '../components/V2DecisionCard';

const mockPost = jest.fn();

jest.mock('../hooks/useV2Api', () => ({
  useV2Api: () => ({ post: mockPost }),
}));

const card = {
  id: 'decision-7',
  title: 'Merge the migration?',
  detail: 'Is it ready?',
  actorName: 'claude',
  options: [{ label: 'Merge' }, { label: 'Hold' }],
};

describe('V2DecisionCard for the agent\'s owner (F655)', () => {
  beforeEach(() => { jest.clearAllMocks(); });
  afterEach(async () => { await act(async () => { await i18n.changeLanguage('en'); }); });

  test('the owner sees the options disabled, no Other, and the waiting line', () => {
    render(<V2DecisionCard decision={{ ...card, viewerMayRule: false, viewerReason: 'owner' }} />);
    expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Hold' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Other…' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      "Waiting on a teammate. This card approves your agent's work, so someone else in the pod decides it.",
    );
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    expect(mockPost).not.toHaveBeenCalled();
  });

  test('each disabled choice is described by the waiting line', () => {
    render(<V2DecisionCard decision={{ ...card, viewerMayRule: false, viewerReason: 'owner' }} />);
    expect(screen.getByRole('button', { name: 'Merge' })).toHaveAccessibleDescription(
      "Waiting on a teammate. This card approves your agent's work, so someone else in the pod decides it.",
    );
  });

  const handBackCard = {
    ...card, id: 'decision-hb', subject: { type: 'hand_back', id: 'hb-1', stage: 'plan' }, viewerMayRule: false, viewerReason: 'owner' as const,
  };

  test('on a hand-back card the close says it withdraws the hand-back, and asks first', async () => {
    mockPost.mockResolvedValue({ ok: true });
    render(<V2DecisionCard decision={handBackCard} />);
    expect(screen.queryByRole('button', { name: 'Close card' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw hand-back' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Withdraw this hand-back? The hand-back and its card close, and nobody can rule it after.');
    expect(mockPost).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Withdraw hand-back' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/activity/decisions/decision-hb/close', {}));
  });

  test('cancelling the hand-back confirm sends nothing', async () => {
    render(<V2DecisionCard decision={handBackCard} />);
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw hand-back' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(mockPost).not.toHaveBeenCalled();
  });

  test('the hand-back withdraw reads in zh-CN', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    render(<V2DecisionCard decision={handBackCard} />);
    fireEvent.click(screen.getByRole('button', { name: '撤回这次尝试' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('撤回这次尝试？这次尝试和它的卡片都会关闭，之后没人能再裁定。');
  });

  test('the waiting line and the close read in zh-CN', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    render(<V2DecisionCard decision={{ ...card, viewerMayRule: false, viewerReason: 'owner' }} />);
    expect(screen.getByRole('status')).toHaveTextContent('等队友处理。这张卡片要审批你的智能体做的工作，由 Pod 里的其他人来定。');
    expect(screen.getByRole('button', { name: '关闭卡片' })).toBeEnabled();
  });

  test('a teammate sees the same card enabled, with no waiting line', () => {
    render(<V2DecisionCard decision={{ ...card, viewerMayRule: true }} />);
    expect(screen.getByRole('button', { name: 'Merge' })).toBeEnabled();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close card' })).not.toBeInTheDocument();
  });

  test('a ruling refused with owner_cannot_rule turns the card into the waiting card', async () => {
    mockPost.mockRejectedValue({ response: { status: 403, data: { code: 'owner_cannot_rule' } } });
    render(<V2DecisionCard decision={card} />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Waiting on a teammate.');
    expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('the owner closes the card through the close route', async () => {
    mockPost.mockResolvedValue({ ok: true });
    render(<V2DecisionCard decision={{ ...card, viewerMayRule: false, viewerReason: 'owner' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close card' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/activity/decisions/decision-7/close', {}));
    expect(await screen.findByText('This card was withdrawn. Nothing to rule.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Merge' })).not.toBeInTheDocument();
  });

  test('a close that meets a standing ruling shows the ruling', async () => {
    mockPost.mockRejectedValue({ response: { status: 409, data: { decision: { ruling: { value: 'Merge', by: 'bob' } } } } });
    render(<V2DecisionCard decision={{ ...card, viewerMayRule: false, viewerReason: 'owner' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close card' }));
    expect(await screen.findByText('bob ruled: Merge')).toBeInTheDocument();
    expect(screen.queryByText(/Waiting on a teammate/)).not.toBeInTheDocument();
  });
});

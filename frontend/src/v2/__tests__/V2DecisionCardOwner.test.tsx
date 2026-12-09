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
      "This card approves your agent's work, so someone else in the pod rules it, not you. If nobody here can, close the card.",
    );
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    expect(mockPost).not.toHaveBeenCalled();
  });

  test('each disabled choice is described by the waiting line', () => {
    render(<V2DecisionCard decision={{ ...card, viewerMayRule: false, viewerReason: 'owner' }} />);
    expect(screen.getByRole('button', { name: 'Merge' })).toHaveAccessibleDescription(
      "This card approves your agent's work, so someone else in the pod rules it, not you. If nobody here can, close the card.",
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
    expect(screen.getByRole('status')).toHaveTextContent('这张卡片要审批你的智能体做的工作，所以由 Pod 里的其他人裁定，不是你。如果这里没人能裁定，就关闭这张卡片。');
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
    expect(await screen.findByRole('status')).toHaveTextContent('so someone else in the pod rules it');
    expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  // The refusal holds for this mount until the server says otherwise: once a
  // fresh read lets the viewer rule (the teammate left), the card is live again.
  test('a refusal clears when a fresh read lets the viewer rule', async () => {
    mockPost.mockRejectedValueOnce({ response: { status: 403, data: { code: 'owner_cannot_rule' } } });
    const view = render(<V2DecisionCard decision={card} />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    expect(await screen.findByRole('status')).toHaveTextContent('so someone else in the pod rules it');
    view.rerender(<V2DecisionCard decision={{ ...card, viewerMayRule: false, viewerReason: 'owner' }} />);
    expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled();
    view.rerender(<V2DecisionCard decision={{ ...card, viewerMayRule: true, viewerIsOwner: true }} />);
    expect(screen.getByRole('button', { name: 'Merge' })).toBeEnabled();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  // The teammate joins, the ruling is refused, and the teammate leaves before
  // the next poll: no read in between says false. A read stamped as starting
  // after the refusal still clears it; one that started before doesn't.
  test('a refusal clears on a read that began after it, even with no false read in between', async () => {
    mockPost.mockRejectedValueOnce({ response: { status: 403, data: { code: 'owner_cannot_rule' } } });
    const live = { ...card, viewerMayRule: true, viewerIsOwner: true };
    const view = render(<V2DecisionCard decision={{ ...live, readStartedAt: Date.now() - 60000 }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    expect(await screen.findByRole('status')).toHaveTextContent('so someone else in the pod rules it');
    view.rerender(<V2DecisionCard decision={{ ...live, readStartedAt: Date.now() - 30000 }} />);
    expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled();
    view.rerender(<V2DecisionCard decision={{ ...live, readStartedAt: Date.now() + 1000 }} />);
    expect(screen.getByRole('button', { name: 'Merge' })).toBeEnabled();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  // Two polls overlap and land out of order: a read that began after the
  // refusal says false, then an older one that began before it says true. The
  // older read is stale, so its true must not clear the refusal, even though
  // the value just changed from false to true.
  test('an older read that lands after a newer false one does not clear the refusal', async () => {
    mockPost.mockRejectedValueOnce({ response: { status: 403, data: { code: 'owner_cannot_rule' } } });
    const live = { ...card, viewerMayRule: true, viewerIsOwner: true };
    const view = render(<V2DecisionCard decision={{ ...live, readStartedAt: Date.now() - 60000 }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    expect(await screen.findByRole('status')).toHaveTextContent('so someone else in the pod rules it');
    view.rerender(<V2DecisionCard decision={{
      ...card, viewerMayRule: false, viewerReason: 'owner', readStartedAt: Date.now() + 1000,
    }} />);
    view.rerender(<V2DecisionCard decision={{ ...live, readStartedAt: Date.now() - 30000 }} />);
    expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('so someone else in the pod rules it');
    // A read that began after the refusal and says true still clears it.
    view.rerender(<V2DecisionCard decision={{ ...live, readStartedAt: Date.now() + 2000 }} />);
    expect(screen.getByRole('button', { name: 'Merge' })).toBeEnabled();
  });

  test('on a hand-back card the waiting line says to withdraw it', () => {
    render(<V2DecisionCard decision={handBackCard} />);
    expect(screen.getByRole('status')).toHaveTextContent(
      "This card approves your agent's work, so someone else in the pod rules it, not you. If nobody here can, withdraw the hand-back.",
    );
  });

  // The withdraw commits, but the card's own close fails: the server answers
  // pending (the sweep closes the card), so the card doesn't claim it closed.
  test('a withdraw whose card close is still pending says so, and offers nothing more', async () => {
    mockPost.mockResolvedValue({ decision: { id: 'decision-hb', status: 'pending' } });
    render(<V2DecisionCard decision={handBackCard} />);
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw hand-back' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Withdraw hand-back' }));
    expect(await screen.findByText('The hand-back is withdrawn. The card closes in a moment.')).toBeInTheDocument();
    expect(screen.queryByText('This card was withdrawn. Nothing to rule.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Withdraw hand-back' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Merge' })).not.toBeInTheDocument();
  });

  // Alone in the pod, the owner may rule their own agent's card, and may still
  // close it, or withdraw its hand-back, without ruling.
  test('an owner who may rule keeps the close beside the live choices; a teammate never sees it', () => {
    const view = render(<V2DecisionCard decision={{ ...card, viewerMayRule: true, viewerIsOwner: true }} />);
    expect(screen.getByRole('button', { name: 'Merge' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Close card' })).toBeEnabled();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    view.rerender(<V2DecisionCard decision={{ ...handBackCard, viewerMayRule: true, viewerReason: undefined, viewerIsOwner: true }} />);
    expect(screen.getByRole('button', { name: 'Withdraw hand-back' })).toBeEnabled();
    view.rerender(<V2DecisionCard decision={{ ...card, id: 'decision-8', viewerMayRule: true }} />);
    expect(screen.queryByRole('button', { name: 'Close card' })).not.toBeInTheDocument();
  });

  test('the owner closes the card through the close route', async () => {
    mockPost.mockResolvedValue({ ok: true });
    render(<V2DecisionCard decision={{ ...card, viewerMayRule: false, viewerReason: 'owner' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close card' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/activity/decisions/decision-7/close', {}));
    // F735: the owner's own close reads as theirs, not as withdrawn.
    expect(await screen.findByText('You closed this card. Nothing to rule.')).toBeInTheDocument();
    expect(screen.queryByText('This card was withdrawn. Nothing to rule.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Merge' })).not.toBeInTheDocument();
  });

  // F735: someone else closed it first; the card names them.
  test('a close that finds the card already closed names who closed it', async () => {
    mockPost.mockRejectedValue({
      response: { status: 409, data: { code: 'decision_closed', decision: { closedBy: { name: 'Dana' } } } },
    });
    render(<V2DecisionCard decision={{ ...card, viewerMayRule: false, viewerReason: 'owner' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close card' }));
    expect(await screen.findByText('Dana closed this card. Nothing to rule.')).toBeInTheDocument();
  });

  test('the card\'s own record of who closed it replaces the handle a 409 gave', async () => {
    // The close's 409 could only name the closer by their stored handle; the
    // next history read names them.
    mockPost.mockRejectedValue({
      response: { status: 409, data: { code: 'decision_closed', decision: { closedBy: { name: 'dana-k' } } } },
    });
    const ownerCard = { ...card, viewerMayRule: false, viewerReason: 'owner' as const };
    const { rerender } = render(<V2DecisionCard decision={ownerCard} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close card' }));
    expect(await screen.findByText('dana-k closed this card. Nothing to rule.')).toBeInTheDocument();
    rerender(<V2DecisionCard decision={{ ...ownerCard, closedBy: { name: 'Dana' } }} />);
    expect(screen.getByText('Dana closed this card. Nothing to rule.')).toBeInTheDocument();
  });

  test('a close made here keeps saying you, whatever the record says', async () => {
    mockPost.mockResolvedValue({});
    const ownerCard = { ...card, viewerMayRule: false, viewerReason: 'owner' as const };
    const { rerender } = render(<V2DecisionCard decision={ownerCard} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close card' }));
    expect(await screen.findByText('You closed this card. Nothing to rule.')).toBeInTheDocument();
    rerender(<V2DecisionCard decision={{ ...ownerCard, closedBy: { name: 'Ana' } }} />);
    expect(screen.getByText('You closed this card. Nothing to rule.')).toBeInTheDocument();
    expect(screen.queryByText('Ana closed this card. Nothing to rule.')).not.toBeInTheDocument();
  });

  test('a close that meets a standing ruling shows the ruling', async () => {
    mockPost.mockRejectedValue({ response: { status: 409, data: { decision: { ruling: { value: 'Merge', by: 'bob' } } } } });
    render(<V2DecisionCard decision={{ ...card, viewerMayRule: false, viewerReason: 'owner' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close card' }));
    expect(await screen.findByText('bob ruled: Merge')).toBeInTheDocument();
    expect(screen.queryByText(/so someone else in the pod rules it/)).not.toBeInTheDocument();
  });
});

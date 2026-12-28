import React from 'react';
import { useTranslation } from 'react-i18next';
import type { GuestAskCandidate } from '../utils/guestAskHint';

interface V2GuestAskHintProps {
  target: GuestAskCandidate;
  onAsk: (handle: string) => void;
  onDismiss: () => void;
}

/**
 * F781: the first thing a person who joined by invite sees above the composer:
 * whose agent is here, and a chip that starts their message with its handle.
 * The composer's own line then says whose turns the answer spends.
 */
const V2GuestAskHint: React.FC<V2GuestAskHintProps> = ({ target, onAsk, onDismiss }) => {
  const { t } = useTranslation();
  return (
    <div className="v2-chat__agent-room-status" role="note" data-testid="guest-ask-hint">
      <div className="v2-chat__agent-room-status-body">
        {target.owner
          ? t('podChat.guestAsk.lead', { agent: target.label, owner: target.owner })
          : t('podChat.guestAsk.leadUnnamed', { agent: target.label })}
        {' '}
        <button type="button" className="v2p-chip v2p-chip--btn" onClick={() => onAsk(target.handle)}>
          @{target.handle}
        </button>
      </div>
      <button
        type="button"
        className="v2p-b v2p-b-g v2p-b-sm"
        aria-label={t('podChat.guestAsk.dismiss')}
        onClick={onDismiss}
      >
        {/* The teammate card's close mark (V2BringTeammate). */}
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
      </button>
    </div>
  );
};

export default V2GuestAskHint;

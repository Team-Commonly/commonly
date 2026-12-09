import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../context/AuthContext';
import axios from '../../utils/axiosConfig';
import { ShellGlyph } from '../icons/glyphs';
import { DISCORD_INVITE_URL } from '../utils/feedbackLinks';
import { useOwnPostThisLoad } from '../utils/ownPost';
import { trackUsage, usageEventsOff } from '../utils/usageEvents';
import './V2DiscordCard.css';

interface DiscordCardUser {
  _id?: string;
  isBot?: boolean;
  verified?: boolean;
  createdAt?: string;
  onboarding?: { firstStartAt?: string; discordCardDismissedAt?: string };
}

// A dismissal reaches the account mark at once, but the signed-in user is
// only re-read on the next page load, so a remount in this load must remember
// it. Both are kept per account, so a sign-out and sign-in as someone else in
// the same tab starts that person fresh.
const closedThisLoad = new Set<string>();
const shownSent = new Set<string>();
/** Test seam: forget dismissals and shown pings from this page load. */
export const resetDiscordCardForTest = (): void => { closedThisLoad.clear(); shownSent.clear(); };

const startOfToday = (): number => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
};

// The card waits for a first real action: a message the person posted (now,
// or a Scout start before), or a visit on a later day than the one they
// signed up on. Accounts made before the card existed meet the second rule
// on their next visit, which is how they get the invite once.
const hasActed = (user: DiscordCardUser, postedThisLoad: boolean): boolean => {
  if (postedThisLoad || user.onboarding?.firstStartAt) return true;
  const created = user.createdAt ? new Date(user.createdAt).getTime() : NaN;
  return Number.isFinite(created) && created < startOfToday();
};

// The dismissal keeps the card away on every device, so it is always sent;
// the shown count is usage data and follows the usage setting (F750).
const recordStep = (step: 'discord-card-shown' | 'discord-card-dismissed'): void => {
  if (step === 'discord-card-shown' && usageEventsOff()) return;
  void axios.post('/api/stats/byo-step', { step }).catch(() => {});
};

const V2DiscordCard: React.FC = () => {
  const { currentUser } = useAuth();
  const { t } = useTranslation();
  const postedThisLoad = useOwnPostThisLoad();
  const user = (currentUser || null) as DiscordCardUser | null;
  const userId = user?._id ? String(user._id) : '';
  const [closedFor, setClosedFor] = useState<string | null>(null);

  // The email reminder takes the same strip; the card waits until it is gone.
  const visible = Boolean(userId)
    && closedFor !== userId
    && !closedThisLoad.has(userId)
    && !user?.isBot
    && user?.verified !== false
    && !user?.onboarding?.discordCardDismissedAt
    && hasActed(user as DiscordCardUser, postedThisLoad);

  useEffect(() => {
    if (!visible || shownSent.has(userId)) return;
    shownSent.add(userId);
    recordStep('discord-card-shown');
  }, [visible, userId]);

  if (!visible) return null;

  const close = () => {
    closedThisLoad.add(userId);
    setClosedFor(userId);
    recordStep('discord-card-dismissed');
  };

  return (
    <section className="v2-discord-card" aria-label="Discord">
      <ShellGlyph name="forum" size={17} className="v2-discord-card__glyph" />
      <p className="v2-discord-card__text">{t('discordCard.message')}</p>
      <a
        className="v2p-b v2p-b-p v2-discord-card__join"
        href={DISCORD_INVITE_URL}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => {
          trackUsage('discord-click', { props: { where: 'card' } });
          close();
        }}
      >
        {t('discordCard.join')}
      </a>
      <button
        type="button"
        className="v2-discord-card__dismiss"
        onClick={close}
        aria-label={t('discordCard.dismiss')}
      >
        <ShellGlyph name="close" size={17} />
      </button>
    </section>
  );
};

export default V2DiscordCard;

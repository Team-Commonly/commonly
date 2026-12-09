/**
 * F781: a person who just joined a pod through an invite lands on a one-time
 * hint to ask someone else's agent there. The redeem page marks the join for
 * this browser tab (sessionStorage), and only a join that added them; the
 * pod's thread shows the hint until they post or dismiss it.
 */
import type { V2Message } from '../hooks/useV2PodDetail';

const JOINED_KEY = 'v2.inviteJoin.joined';

export const markInviteJoined = (podId: string): void => {
  try { sessionStorage.setItem(JOINED_KEY, podId); } catch { /* the hint is optional */ }
};

export const joinedByInviteHere = (podId: string | undefined | null): boolean => {
  if (!podId) return false;
  try { return sessionStorage.getItem(JOINED_KEY) === podId; } catch { return false; }
};

export const clearInviteJoined = (): void => {
  try { sessionStorage.removeItem(JOINED_KEY); } catch { /* nothing to clear */ }
};

export interface GuestAskCandidate {
  /** The handle the composer inserts, `@` excluded. */
  handle: string;
  label: string;
  owner?: string;
  /** The agent's username in the thread, to find its posts. */
  username: string;
  /**
   * The agent's User id, when the pod's members list it. A live post can carry
   * a display label where history carries the username, so its posts are
   * found by id first.
   */
  userId?: string;
}

const authorIdOf = (message: V2Message): string => String(
  message.user_id || (typeof message.userId === 'string' ? message.userId : message.userId?._id) || '',
);
const authorNameOf = (message: V2Message): string => String(
  message.user?.username || (typeof message.userId === 'object' ? message.userId?.username : '') || '',
).toLowerCase();

/** Whether the viewer has posted in what's loaded. */
export const viewerHasPosted = (messages: V2Message[], viewerId: string | null | undefined): boolean => (
  Boolean(viewerId) && messages.some((message) => authorIdOf(message) === String(viewerId))
);

/**
 * The agent to point the guest at: of the ones someone else installed that can
 * hear a mention now, the one that posted last in view, else the first.
 */
export const guestAskTarget = (
  candidates: GuestAskCandidate[], messages: V2Message[],
): GuestAskCandidate | null => {
  if (!candidates.length) return null;
  const byId = new Map(candidates.filter((candidate) => candidate.userId)
    .map((candidate) => [String(candidate.userId), candidate]));
  const byUsername = new Map(candidates.map((candidate) => [candidate.username.toLowerCase(), candidate]));
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const hit = byId.get(authorIdOf(messages[i])) || byUsername.get(authorNameOf(messages[i]));
    if (hit) return hit;
  }
  return candidates[0];
};

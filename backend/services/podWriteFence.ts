/**
 * F718: a pod being deleted takes no new writes.
 *
 * Deleting a solo pod (soloPodService.deleteSoloPod) closes it at its first
 * solo check, keeps it closed for soloPodSettle, scans it one last time for
 * anything someone else wrote, then deletes it. Each path that writes a
 * person's or an agent's content into a pod calls refuseIfPodClosed before its
 * write (since F719 every agent message, in AgentMessageService.postMessage
 * and again in _postToTarget, which the server's own posts in an agent's name
 * call directly, plus an agent's comment and feed post; so a backup taken at
 * the delete holds every row of theirs it removes), and a closed pod
 * refuses it: 409 while it's closing, 404 once it's gone. Nothing
 * was written, so nothing has to be taken back.
 *
 * A write that passed this check before the close can still land after it.
 * One that lands before the final scan is in that scan and keeps the pod; the
 * settle gives it soloPodSettle to land. A write slower than that can land
 * after the scan and go with the pod. That is the bound, and
 * docs/api/account-deletion.md says so.
 *
 * The pod is open again when:
 * - the delete pass keeps it (it found someone else) and clears the flag;
 * - its version moves past the one the close recorded. Every way into a pod
 *   (join, invite, an agent's install) bumps the version, so a join opens it
 *   in the same write that adds the member, and the delete, which needs that
 *   version, can't run;
 * - the flag is older than POD_CLOSING_TTL_MS by the database's clock, as when
 *   the delete pass stopped running. The delete itself only runs while the
 *   flag is less than half that old, by the same clock, so the two never
 *   disagree about whether the pod is closed.
 */
import mongoose from 'mongoose';
import Pod from '../models/Pod';

export const POD_CLOSING_TTL_MS = 60 * 60 * 1000;

export class PodClosedError extends Error {
  status: number;

  code: 'pod_gone' | 'pod_closing';

  constructor(gone: boolean) {
    super(gone
      ? 'This pod no longer exists.'
      : 'This pod is being deleted, so this wasn\'t saved.');
    this.name = 'PodClosedError';
    this.status = gone ? 404 : 409;
    this.code = gone ? 'pod_gone' : 'pod_closing';
  }
}

// Open: no closing flag, a flag older than the TTL by the database's clock, or
// a version that moved past the one the close recorded.
const OPEN = {
  $or: [
    { 'soloCheck.closing': null },
    { $expr: { $lte: ['$soloCheck.closing', { $subtract: ['$$NOW', POD_CLOSING_TTL_MS] }] } },
    { $expr: { $ne: [{ $ifNull: ['$__v', null] }, { $ifNull: ['$soloCheck.version', null] }] } },
  ],
};

/**
 * Call before a write into a pod. Returns when the pod is open; otherwise it
 * throws PodClosedError (409 while the pod is closing, 404 once it's gone).
 */
export const refuseIfPodClosed = async (podId: unknown): Promise<void> => {
  // Only a real pod id goes into the query: a value shaped like
  // { $ne: null } would match any open pod. Anything else names no pod.
  const raw = String(podId);
  if (!/^[a-f0-9]{24}$/i.test(raw) || !mongoose.Types.ObjectId.isValid(raw)) throw new PodClosedError(true);
  const id = new mongoose.Types.ObjectId(raw);
  // From the primary, whatever the connection's default: a lagging copy could
  // still show a pod open after its flag went up.
  if (await Pod.exists({ _id: id, ...OPEN }).read('primary')) return;
  throw new PodClosedError(!(await Pod.exists({ _id: id }).read('primary')));
};

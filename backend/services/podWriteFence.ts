/**
 * F718: a write that lands in a pod after its solo delete began is withdrawn.
 *
 * Deleting a solo pod (soloPodService.deleteSoloPod) flags it closing, scans
 * it one last time for anything someone else wrote, then deletes it. A write
 * that was let in before the flag can still land at any moment, because
 * nothing bounds how long a request takes between its membership check and
 * its insert. So each path that writes a person's content into a pod calls
 * keepWriteIfPodOpen right after its write:
 *
 * - a write that lands before the final scan is in that scan, and keeps the
 *   pod;
 * - a write that lands after it finds the pod closing or gone, withdraws
 *   itself and is refused. The flag goes up before the scan, and the write
 *   lands before its own check, so one of the two always sees the other.
 *
 * The check reads the pod from the primary, with the database's clock. A
 * close that is abandoned clears its flag at once. One whose process died
 * stops counting after POD_CLOSING_TTL_MS, and the delete itself only runs
 * while less than half of that has passed (by the same clock), so the two
 * never disagree about whether the flag still holds.
 */
import Pod from '../models/Pod';

export const POD_CLOSING_TTL_MS = 10 * 60 * 1000;

export class PodClosedError extends Error {
  status: number;

  code: 'pod_gone' | 'pod_closing';

  constructor(gone: boolean) {
    super(gone
      ? 'This pod no longer exists.'
      : 'This pod is being deleted, so this wasn\'t saved. If the pod is still here in a minute, try again.');
    this.name = 'PodClosedError';
    this.status = gone ? 404 : 409;
    this.code = gone ? 'pod_gone' : 'pod_closing';
  }
}

// Open: no closing flag, or one older than the TTL by the database's clock.
const OPEN = {
  $or: [
    { 'soloCheck.closing': null },
    { $expr: { $lte: ['$soloCheck.closing', { $subtract: ['$$NOW', POD_CLOSING_TTL_MS] }] } },
  ],
};

/**
 * Call right after a write into a pod has landed. Returns when the pod is
 * open. Otherwise it runs `withdraw` (which removes that write) and throws
 * PodClosedError: 409 while the pod is closing, 404 once it's gone. A check
 * that can't be read withdraws too and rethrows, so a failed send is never a
 * stored one.
 */
export const keepWriteIfPodOpen = async (
  podId: unknown,
  withdraw: () => Promise<unknown>,
): Promise<void> => {
  let gone = false;
  try {
    // From the primary, whatever the connection's default: a lagging copy
    // could still show a pod open after its flag went up.
    if (await Pod.exists({ _id: podId, ...OPEN }).read('primary')) return;
    gone = !(await Pod.exists({ _id: podId }).read('primary'));
  } catch (err) {
    await withdraw();
    throw err;
  }
  await withdraw();
  throw new PodClosedError(gone);
};

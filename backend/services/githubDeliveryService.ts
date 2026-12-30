/**
 * GitHub sends an event once and never comes back to one that failed. So the
 * receipt keeps what the event asks for (`work`) until that is done, saved in the
 * same write that says we have the event. The route does it at once. The sweep
 * does what is left when that failed, or the server stopped.
 *
 * A second run changes nothing: a merge's tasks are finished once and the receipt
 * says so, the task itself keeps the wakes it owes (taskOwedWakes), and the chat
 * takes an event's card once.
 */
import {
  finishGithubGigDelivery, releaseGithubGigDelivery, takeUnfinishedGithubGigDelivery, type GithubDeliveryWork,
} from '../repositories/githubGigDeliveryRepository';
import { boundPodForGithubEvent, sayMergeNotRecorded } from './githubGigService';
import { eventHandlers } from './installable/eventHandlers';

// Far longer than a run takes. One that stalls for longer can end up beside the
// next, which is why no step relies on running alone.
const RUN_MS = 2 * 60 * 1000;
// About a day of them. Tries are counted, not hours, because only a running
// server makes one: after a weekend off it still does what it owes.
const GIVE_UP_AFTER_TRIES = 500;
// While a store is away each run fails slowly, and by the end of a long line the
// first event is due again. So a sweep stops here, and the next minute's goes on.
const EVENTS_PER_SWEEP = 50;

/** What a run needs of the event. Nothing anyone wrote in it goes along. */
export const githubDeliveryWork = (
  podId: string,
  eventType: string,
  payload: any,
  location: GithubDeliveryWork['location'],
  now = new Date(),
): GithubDeliveryWork => ({
  podId,
  eventType,
  payload: {
    action: String(payload.action),
    ...(payload.pull_request?.merged === true ? { pull_request: { merged: true } } : {}),
    ...(typeof payload.review?.state === 'string' ? { review: { state: payload.review.state.slice(0, 40) } } : {}),
  },
  location,
  receivedAt: now,
  startedAt: now,
  tries: 0,
});

/** Does what one saved event asks for. False when it has to be tried again. */
export const runGithubDelivery = async (
  deliveryId: string, { podId, eventType, payload, location, receivedAt, tasksDone }: GithubDeliveryWork,
): Promise<boolean> => {
  try {
    await eventHandlers['github.gig']({
      podId, eventType, payload, location, receivedAt, tasksDone, deliveryId,
    } as any);
    await finishGithubGigDelivery(deliveryId);
    return true;
  } catch {
    console.warn('[github-gig] bound delivery processing failed', { deliveryId, eventType, podId });
    return false;
  }
};

/** Every minute, on every replica. Whoever moves `startedAt` has the run. */
export const sweepGithubDeliveries = async (clock = () => new Date()): Promise<void> => {
  if (process.env.GITHUB_GIG_ENABLED !== 'true') return;
  for (let n = 0; n < EVENTS_PER_SWEEP; n += 1) {
    // Read for each event: with the sweep's own start, one taken late in a slow
    // sweep would look long overdue to the next sweep, which would take it too.
    const now = clock();
    const taken = await takeUnfinishedGithubGigDelivery(new Date(+now - RUN_MS), now);
    if (!taken) return;
    const { deliveryId, work } = taken;
    const names = { deliveryId, eventType: work.eventType, podId: work.podId };
    try {
      if (work.tries > GIVE_UP_AFTER_TRIES) {
        // Decided before the run, so an event that hangs or stops the server is given
        // up too. Without its receipt, it is taken again when somebody resends it.
        // A task that can't be written may be why it failed, so that mustn't keep it.
        await sayMergeNotRecorded(work).catch(() => {});
        await releaseGithubGigDelivery(deliveryId);
        console.error('[github-gig] gave up on a delivery', names);
      } else if (await boundPodForGithubEvent(work.location) !== work.podId) {
        // The pod no longer follows the repository, so nothing more is posted or closed there.
        await finishGithubGigDelivery(deliveryId);
      } else {
        await runGithubDelivery(deliveryId, work);
      }
    } catch {
      // The take counted this try, and the other events still get theirs.
      console.warn('[github-gig] owed delivery could not be run', names);
    }
  }
};

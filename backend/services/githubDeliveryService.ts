/**
 * GitHub sends an event once and never comes back to one that failed. So the
 * receipt keeps what the event asks for (`work`) until that is done, saved in the
 * same write that says we have the event. The route does it at once. The sweep
 * does what is left when that failed, or the server stopped.
 *
 * A second run changes nothing: a task finishes once per merge, the task itself
 * keeps the wakes it owes (taskOwedWakes), and the card is looked for first.
 */
import {
  finishGithubGigDelivery, releaseGithubGigDelivery, takeUnfinishedGithubGigDelivery, type GithubDeliveryWork,
} from '../repositories/githubGigDeliveryRepository';
import { boundPodForGithubEvent } from './githubGigService';
import { eventHandlers } from './installable/eventHandlers';

// Far longer than a run takes, so a second one never starts beside the first.
const RUN_MS = 2 * 60 * 1000;
// About a day of them. Tries are counted, not hours, because only a running
// server makes one: after a weekend off it still does what it owes.
const GIVE_UP_AFTER_TRIES = 500;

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
  deliveryId: string, { podId, eventType, payload, location, receivedAt }: GithubDeliveryWork,
): Promise<boolean> => {
  try {
    await eventHandlers['github.gig']({ podId, eventType, payload, location, receivedAt, deliveryId } as any);
    await finishGithubGigDelivery(deliveryId);
    return true;
  } catch {
    console.warn('[github-gig] bound delivery processing failed', { deliveryId, eventType, podId });
    return false;
  }
};

/** Every minute, on every replica. Whoever moves `startedAt` has the run. */
export const sweepGithubDeliveries = async (now = new Date()): Promise<void> => {
  if (process.env.GITHUB_GIG_ENABLED !== 'true') return;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const taken = await takeUnfinishedGithubGigDelivery(new Date(+now - RUN_MS), now);
    if (!taken) return;
    const { deliveryId, work } = taken;
    // The pod no longer follows the repository, so nothing more is posted or closed there.
    // eslint-disable-next-line no-await-in-loop
    if (await boundPodForGithubEvent(work.location) !== work.podId) {
      // eslint-disable-next-line no-await-in-loop
      await finishGithubGigDelivery(deliveryId);
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    if (await runGithubDelivery(deliveryId, work) || work.tries < GIVE_UP_AFTER_TRIES) continue;
    // Without its receipt, the event is taken again when somebody resends it on GitHub.
    // eslint-disable-next-line no-await-in-loop
    await releaseGithubGigDelivery(deliveryId);
    console.error('[github-gig] gave up on a delivery', { deliveryId, eventType: work.eventType, podId: work.podId });
  }
};

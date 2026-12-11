/**
 * Who can reach a pod, as the rules that decide what may be kept in it read
 * that. Two tests for two jobs (ADR-003 amendment F775 §A1):
 *
 * - `confirmedPrivateFields`: ADR-038 §4's field test. `publicRead` false,
 *   `communityListed` false and `joinPolicy` 'invite-only'; a missing field
 *   fails, so a legacy pod is never confirmed private by accident. Work
 *   sharing (agentWorkState.podCarriesWork) and memory promotion and sharing
 *   (agentMemoryScope.confirmedPrivate) both use it, each adding its own rule
 *   for DM pods.
 * - `exposedToStrangers`: whether someone outside the pod can read it today,
 *   by the app's own two paths: the public-read gate a non-member hits
 *   (routes/showcase.ts `pod.publicRead !== true` → not public) and the
 *   community listing (podListing.COMMUNITY_LISTING_QUERY / isCommunityListed,
 *   which need `true`). Both read a missing field as not exposed, as
 *   podVisibility.ts does, so this does too.
 */
import { isCommunityListed } from './podListing';

export type PodPrivacyFields = {
  type?: unknown;
  publicRead?: unknown;
  communityListed?: unknown;
  joinPolicy?: unknown;
};

/** ADR-038 §4's field test. A missing field fails. */
export const confirmedPrivateFields = (pod: PodPrivacyFields | null | undefined): boolean => Boolean(pod)
  && pod!.publicRead === false
  && pod!.communityListed === false
  && pod!.joinPolicy === 'invite-only';

/**
 * Readable or findable by someone who isn't a member, as the app's gates
 * decide: the showcase gate and the Community listing, called, not restated.
 * Listing needs `publicRead` too, so `communityListed` alone exposes nothing.
 */
export const exposedToStrangers = (pod: PodPrivacyFields | null | undefined): boolean => Boolean(pod)
  && (pod!.publicRead === true || isCommunityListed(pod!));

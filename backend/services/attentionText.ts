/**
 * F704: text the server writes into an attention row, kept as a key and its
 * params so the viewer's shell renders it in their own language. The row
 * keeps its English `title` and `detail` beside the key: the Needs-you email,
 * a client that predates the key, and every row written before it read those.
 *
 * A param is a name, a number, the person's or agent's own words, or one
 * nested ref for a word the server would otherwise write in English (a
 * duration, "a hand-back"). Only one level of nesting. A missing name is not
 * a nested word: the sentence without it gets a key of its own, since a
 * nested word sits inside the spacing a name needs ("有人 向 你的智能体").
 *
 * The frontend labels every key below in each language under
 * `attentionText.<key>`; attentionTextCoverage.test.ts fails on one without.
 */
export type AttentionTextKey =
  // Row titles
  | 'blocked'
  | 'blockedUnnamed'
  | 'mentioned'
  | 'mentionedUnnamed'
  | 'approvalRequested'
  | 'approvalRequestedUnnamed'
  | 'runRequestAsked'
  | 'runRequestAskedBySomeone'
  | 'runRequestAskedOfYourAgent'
  | 'runRequestAskedUnnamed'
  | 'decisionRequested'
  | 'taskNeedsAttention'
  | 'handBackReviewWaiting'
  | 'handBackWaitingOn'
  | 'handBackWaitingOnReviewer'
  | 'spendCapStopped'
  | 'stalledConnect'
  | 'hostedMcpDrift'
  | 'agentDark'
  | 'agentSignedOut'
  | 'agentLoginFailed'
  | 'ownershipOfferAgent'
  | 'ownershipOfferPod'
  | 'ownershipOfferPodOrphaned'
  | 'agentFailing'
  | 'agentsFailing'
  | 'agentWorksAgain'
  | 'agentsWorkAgain'
  | 'modelOutage'
  | 'modelOutageOver'
  // Row details
  | 'handBackOverdueReviewerPlan'
  | 'handBackOverdueReviewerResult'
  | 'handBackOverdueRequesterPlan'
  | 'handBackOverdueRequesterResult'
  | 'handBackOverdueRequesterPlanUnnamed'
  | 'handBackOverdueRequesterResultUnnamed'
  | 'spendCapStoppedDetail'
  | 'stalledConnectDetail'
  | 'stalledConnectDetailConnectable'
  | 'hostedMcpDriftDetail'
  | 'agentDarkDetail'
  | 'agentDarkDetailUnnamed'
  | 'agentSignedOutDetail'
  | 'agentLoginFailedDetail'
  | 'ownershipOfferAgentDetail'
  | 'ownershipOfferPodDetail'
  | 'agentFailingDetail'
  | 'agentWorksAgainDetail'
  | 'modelOutageDetail'
  | 'modelOutageDetailNoModel'
  | 'modelOutageOverDetail'
  // Words a param can carry
  | 'failKeyRefused'
  | 'failLimit'
  | 'failServerError'
  | 'failTimedOut'
  | 'failUnreachable'
  | 'failSiteSettings'
  | 'failOwnerKey'
  | 'failOwnerLimit'
  | 'failTooLong'
  | 'failGuard'
  | 'failOther'
  | 'failMixed'
  | 'fixAdmin'
  | 'fixOwnKey'
  | 'fixShorter'
  | 'fixGuard'
  | 'fixUnknown'
  | 'fixServerLog'
  | 'aHandBack'
  | 'durationHours'
  | 'durationDays';

type Scalar = string | number;
export interface AttentionTextLeaf { key: AttentionTextKey; params?: Record<string, Scalar> }
export interface AttentionTextRef { key: AttentionTextKey; params?: Record<string, Scalar | AttentionTextLeaf> }
export interface AttentionText { title?: AttentionTextRef; detail?: AttentionTextRef }

export function textRef(key: AttentionTextKey, params?: Record<string, Scalar>): AttentionTextLeaf;
export function textRef(key: AttentionTextKey, params?: Record<string, Scalar | AttentionTextLeaf>): AttentionTextRef;
export function textRef(key: AttentionTextKey, params?: Record<string, Scalar | AttentionTextLeaf>): AttentionTextRef {
  return params ? { key, params } : { key };
}

/** How long something has waited, as the hand-back sweep words it: whole hours under a day, then whole days. */
export const waitedText = (since: Date, now: Date): AttentionTextLeaf => {
  const hours = Math.max(1, Math.floor((now.getTime() - since.getTime()) / (60 * 60 * 1000)));
  if (hours < 24) return textRef('durationHours', { count: hours });
  return textRef('durationDays', { count: Math.floor(hours / 24) });
};

export default { textRef, waitedText };
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports.default; Object.assign(module.exports, exports);

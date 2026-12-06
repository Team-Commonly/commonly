/**
 * F704: text the server writes into an attention row, kept as a key and its
 * params so the viewer's shell renders it in their own language. The row
 * keeps its English `title` and `detail` beside the key: the Needs-you email,
 * a client that predates the key, and every row written before it read those.
 *
 * A param is a name, a number, the person's or agent's own words, or one
 * nested ref for a word the server would otherwise write in English (a
 * fallback name, a duration). Only one level of nesting.
 *
 * The frontend labels every key below in each language under
 * `attentionText.<key>`; attentionTextCoverage.test.ts fails on one without.
 */
export type AttentionTextKey =
  // Row titles
  | 'blocked'
  | 'mentioned'
  | 'approvalRequested'
  | 'approvalRequestedUnnamed'
  | 'runRequestAsked'
  | 'decisionRequested'
  | 'taskNeedsAttention'
  | 'handBackReviewWaiting'
  | 'handBackWaitingOn'
  | 'spendCapStopped'
  | 'stalledConnect'
  | 'hostedMcpDrift'
  // Row details
  | 'handBackOverdueReviewerPlan'
  | 'handBackOverdueReviewerResult'
  | 'handBackOverdueRequesterPlan'
  | 'handBackOverdueRequesterResult'
  | 'spendCapStoppedDetail'
  | 'stalledConnectDetail'
  | 'stalledConnectDetailConnectable'
  | 'hostedMcpDriftDetail'
  // Words a param can carry
  | 'someone'
  | 'yourAgent'
  | 'theReviewer'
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

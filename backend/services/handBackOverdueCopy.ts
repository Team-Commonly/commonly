import { textRef, waitedText, type AttentionText, type AttentionTextRef } from './attentionText';

/**
 * Copy for a hand-back stage that has waited past the overdue time (ADR-037,
 * F654): the row the reviewer and the requester each get.
 *
 * The English is the email's and older clients'. The keys are the same words
 * for the viewer's shell, which renders them in their language (F704). Both
 * come from the same inputs here, so they can't drift apart. The ask is the
 * requester's own words and goes in as a param, never translated.
 */

/** How long a stage has waited, in English: whole hours under a day, then whole days. */
export const waitedFor = (since: Date, now: Date): string => {
  const hours = Math.max(1, Math.floor((now.getTime() - since.getTime()) / (60 * 60 * 1000)));
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? 'day' : 'days'}`;
};

export const composeHandBackOverdueNotice = ({
  stage, toReviewer, agent, reviewerLabel, askedText, since, now,
}: {
  stage: 'plan' | 'result';
  /** The reviewer's row; otherwise the requester's. */
  toReviewer: boolean;
  agent: string;
  /** The reviewer's name, or '' when it can't be read. */
  reviewerLabel: string;
  /** The ask, one line; '' when it has no text. */
  askedText: string;
  since: Date;
  now: Date;
}): { title: string; detail: string; i18n: AttentionText } => {
  const asked = askedText || 'a hand-back';
  const reviewerName = reviewerLabel || 'the reviewer';
  const waited = waitedFor(since, now);
  const sent = stage === 'plan' ? `${agent} sent this plan ${waited} ago` : `${agent} handed this back ${waited} ago`;
  const verb = stage === 'plan' ? 'plan' : 'result';
  const title = toReviewer ? `Still waiting on your review: ${asked}` : `Waiting on ${reviewerName}: ${asked}`;
  const detail = toReviewer
    ? `${sent}, and nobody has ruled it. Accept or refuse the ${verb} on its card.`
    : `${sent}, and ${reviewerName} hasn't ruled it. `
      + 'The agent or its owner can withdraw it and send it to another reviewer.';

  const age = waitedText(since, now);
  const titleParam = askedText || textRef('aHandBack');
  let titleKey: AttentionTextRef;
  let detailKey: AttentionTextRef;
  if (toReviewer) {
    titleKey = textRef('handBackReviewWaiting', { title: titleParam });
    detailKey = textRef(stage === 'plan' ? 'handBackOverdueReviewerPlan' : 'handBackOverdueReviewerResult', {
      agent, age,
    });
  } else if (reviewerLabel) {
    titleKey = textRef('handBackWaitingOn', { reviewer: reviewerLabel, title: titleParam });
    detailKey = textRef(stage === 'plan' ? 'handBackOverdueRequesterPlan' : 'handBackOverdueRequesterResult', {
      agent, age, reviewer: reviewerLabel,
    });
  } else {
    titleKey = textRef('handBackWaitingOnReviewer', { title: titleParam });
    detailKey = textRef(
      stage === 'plan' ? 'handBackOverdueRequesterPlanUnnamed' : 'handBackOverdueRequesterResultUnnamed',
      { agent, age },
    );
  }
  return { title, detail, i18n: { title: titleKey, detail: detailKey } };
};

export default { composeHandBackOverdueNotice, waitedFor };
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

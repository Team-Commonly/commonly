const { composeHandBackOverdueNotice } = require('../../../services/handBackOverdueCopy');
const { renderRowEn } = require('../../utils/attentionTextEn');

// F704: an overdue hand-back row's English and its keys come from the same
// inputs, and the keys render to the same English in every case. A missing
// name or ask gets a sentence of its own, never a nested word inside the
// spacing a name needs.
describe('the hand-back overdue row', () => {
  const now = new Date('2026-12-06T12:00:00Z');
  const ago = (hours) => new Date(now.getTime() - hours * 60 * 60 * 1000);
  const cases = [];
  ['plan', 'result'].forEach((stage) => [true, false].forEach((toReviewer) => ['Bob', ''].forEach((reviewerLabel) => (
    ['Fix the flaky login test', ''].forEach((askedText) => [0.5, 1, 5, 24, 49, 75].forEach((hours) => {
      cases.push([stage, toReviewer, reviewerLabel, askedText, hours]);
    }))))));

  test.each(cases)('stage %s, to the reviewer %p, reviewer %p, ask %p, %p hours: the keys read as the English', (
    stage, toReviewer, reviewerLabel, askedText, hours,
  ) => {
    const notice = composeHandBackOverdueNotice({
      stage, toReviewer, agent: 'Scribe', reviewerLabel, askedText, since: ago(hours), now,
    });
    expect(renderRowEn(notice)).toEqual({ title: notice.title, detail: notice.detail });
  });

  test('the English names the reviewer, or says "the reviewer" when it can\'t', () => {
    const named = composeHandBackOverdueNotice({
      stage: 'plan', toReviewer: false, agent: 'Scribe', reviewerLabel: 'Bob', askedText: 'Fix it', since: ago(49), now,
    });
    expect(named.title).toBe('Waiting on Bob: Fix it');
    expect(named.detail).toBe("Scribe sent this plan 2 days ago, and Bob hasn't ruled it. "
      + 'The agent or its owner can withdraw it and send it to another reviewer.');
    const unnamed = composeHandBackOverdueNotice({
      stage: 'result', toReviewer: false, agent: 'Scribe', reviewerLabel: '', askedText: '', since: ago(1), now,
    });
    expect(unnamed.title).toBe('Waiting on the reviewer: a hand-back');
    expect(unnamed.detail).toMatch(/^Scribe handed this back 1 hour ago, and the reviewer hasn't ruled it\./);
  });

  test('a missing reviewer is a key of its own; the ask and the duration are params', () => {
    const notice = composeHandBackOverdueNotice({
      stage: 'result', toReviewer: false, agent: 'Scribe', reviewerLabel: '', askedText: '', since: ago(5), now,
    });
    expect(notice.i18n).toEqual({
      title: { key: 'handBackWaitingOnReviewer', params: { title: { key: 'aHandBack' } } },
      detail: { key: 'handBackOverdueRequesterResultUnnamed', params: { agent: 'Scribe', age: { key: 'durationHours', params: { count: 5 } } } },
    });
    const toReviewer = composeHandBackOverdueNotice({
      stage: 'plan', toReviewer: true, agent: 'Scribe', reviewerLabel: '', askedText: 'Fix it', since: ago(49), now,
    });
    expect(toReviewer.i18n).toEqual({
      title: { key: 'handBackReviewWaiting', params: { title: 'Fix it' } },
      detail: { key: 'handBackOverdueReviewerPlan', params: { agent: 'Scribe', age: { key: 'durationDays', params: { count: 2 } } } },
    });
  });
});

import type { TFunction } from 'i18next';
import i18n, { i18nReady } from '../../i18n';
import { attentionRowText, attentionText } from '../utils/attentionText';

// F704: an attention row's server-written text, rendered from its key in the
// viewer's language, and the stored English whenever the key can't be read.
describe('attentionText', () => {
  beforeAll(async () => { await i18nReady; });
  afterEach(async () => { await i18n.changeLanguage('en'); });
  // Bound per call, so a language change in a test applies to the next render.
  const t = ((...args: unknown[]) => (i18n.t as (...a: unknown[]) => string)(...args)) as unknown as TFunction;

  const overdue = {
    key: 'handBackOverdueRequesterPlanUnnamed',
    params: { agent: 'Scribe', age: { key: 'durationDays', params: { count: 2 } } },
  };

  test('renders a key with a nested duration, in English and in zh-CN', async () => {
    expect(attentionText(t, overdue, 'stored')).toBe(
      "Scribe sent this plan 2 days ago, and the reviewer hasn't ruled it. "
        + 'The agent or its owner can withdraw it and send it to another reviewer.',
    );
    await i18n.changeLanguage('zh-CN');
    expect(attentionText(t, overdue, 'stored')).toBe(
      'Scribe 2天前发来了这个计划，审核人还没有裁定。智能体或它的所有者可以撤回，改交给其他审核人。',
    );
  });

  // A missing name has a sentence of its own, so no nested word lands inside
  // the spacing a name needs. A nested word is for what isn't a name.
  test('renders a nested word, in English and in zh-CN', async () => {
    const waiting = { key: 'handBackWaitingOnReviewer', params: { title: { key: 'aHandBack' } } };
    expect(attentionText(t, waiting, 'stored')).toBe('Waiting on the reviewer: a hand-back');
    await i18n.changeLanguage('zh-CN');
    expect(attentionText(t, waiting, 'stored')).toBe('正在等审核人处理：一项交回的工作');
    expect(attentionText(t, { key: 'runRequestAskedUnnamed' }, 'stored')).toBe('有人向你的智能体提了请求');
  });

  test('picks the singular and plural in English', () => {
    const hours = (count: number) => attentionText(t, {
      key: 'handBackOverdueReviewerResult', params: { agent: 'Scribe', age: { key: 'durationHours', params: { count } } },
    }, 'stored');
    expect(hours(1)).toContain('handed this back 1 hour ago');
    expect(hours(5)).toContain('handed this back 5 hours ago');
  });

  test.each([
    ['no ref', undefined],
    ['a key this build has no label for', { key: 'somethingNew' }],
    ['a key that is not a plain word', { key: 'blocked.extra' }],
    ['a key that is not a string', { key: 7 }],
    ['params that are not an object', { key: 'blocked', params: 'Scout' }],
    ['a nested word this build has no label for', { key: 'handBackReviewWaiting', params: { title: { key: 'nobodyKnows' } } }],
    ['a ref missing a param its label uses', { key: 'blocked', params: {} }],
    ['a ref with no params where its label needs one', { key: 'blocked' }],
    ['a nested word missing a param its label uses', { key: 'handBackReviewWaiting', params: { title: { key: 'blocked', params: {} } } }],
    ['a word nested two levels deep', { key: 'handBackReviewWaiting', params: { title: { key: 'aHandBack', params: { x: { key: 'aHandBack' } } } } }],
  ])('falls back to the stored English for %s', (_label, ref) => {
    expect(attentionText(t, ref as never, 'Scout is blocked')).toBe('Scout is blocked');
  });

  test('a row without keys reads as stored; a keyed row reads in the viewer\'s language', async () => {
    await i18n.changeLanguage('zh-CN');
    expect(attentionRowText(t, { title: 'Scout is blocked', detail: 'I need the staging key.' }))
      .toEqual({ title: 'Scout is blocked', detail: 'I need the staging key.' });
    expect(attentionRowText(t, {
      title: 'Scout is blocked', detail: 'I need the staging key.', i18n: { title: { key: 'blocked', params: { name: 'Scout' } } },
    })).toEqual({ title: 'Scout 受阻了', detail: 'I need the staging key.' });
  });
});

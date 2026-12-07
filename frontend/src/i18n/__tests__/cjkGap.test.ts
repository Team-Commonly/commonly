// F723: zh-CN spaces hanzi from Latin text and never hanzi from hanzi, so a
// template holding a name can't carry the space itself. `{{name, gap}}` asks
// the zh-only formatter to add it from the name's own edges.
import fs from 'fs';
import path from 'path';
import i18n, { i18nReady } from '..';
import { cjkGap } from '../cjkGap';

describe('cjkGap: the space beside a name in a zh template', () => {
  it('spaces a Latin name on both sides and a CJK name on neither', () => {
    expect(cjkGap('Maya', 'zh-CN')).toBe(' Maya ');
    expect(cjkGap('周屿', 'zh-CN')).toBe('周屿');
  });

  it('decides each side by that edge of the name', () => {
    expect(cjkGap('Bea Ruiz和周屿', 'zh-CN')).toBe(' Bea Ruiz和周屿');
    expect(cjkGap('周屿和Dan', 'zh-CN')).toBe('周屿和Dan ');
    expect(cjkGap('Agent 7', 'zh-CN')).toBe(' Agent 7 ');
    // Latin punctuation and symbols count as Latin; full-width punctuation as CJK.
    expect(cjkGap('Maya (bot)', 'zh-CN')).toBe(' Maya (bot) ');
    expect(cjkGap('@maya', 'zh-CN')).toBe(' @maya ');
    expect(cjkGap('周屿（审核）', 'zh-CN')).toBe('周屿（审核）');
    // Full-width letters and digits are drawn at a hanzi's width, so they sit flush too.
    expect(cjkGap('Ｍａｙａ７', 'zh-CN')).toBe('Ｍａｙａ７');
    expect(cjkGap('Ｍａｙａ７', 'zh-CN', { side: 'end' })).toBe('Ｍａｙａ７');
    // An edge that is already a space gets no second one.
    expect(cjkGap(' Maya', 'zh-CN')).toBe(' Maya ');
  });

  it('limits the space to one side when asked', () => {
    expect(cjkGap('Maya', 'zh-CN', { side: 'end' })).toBe('Maya ');
    expect(cjkGap('Maya', 'zh-CN', { side: 'start' })).toBe(' Maya');
  });

  it('leaves the value alone outside Chinese, and an empty one empty', () => {
    expect(cjkGap('Maya', 'en')).toBe('Maya');
    expect(cjkGap('Maya', undefined)).toBe('Maya');
    expect(cjkGap('', 'zh-CN')).toBe('');
    expect(cjkGap(null, 'zh-CN')).toBe('');
    expect(cjkGap(undefined, 'zh-CN')).toBe('');
  });
});

describe('the decision card reads names with the right spacing (F723)', () => {
  beforeAll(async () => {
    await i18nReady;
  });
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('in Chinese, spaces Latin names and runs CJK names into the text', async () => {
    await i18n.changeLanguage('zh-CN');
    expect(i18n.t('activity.decision.waitingOn', { names: '周屿' })).toBe('等待周屿裁定。');
    expect(i18n.t('activity.decision.waitingOn', { names: 'Maya' })).toBe('等待 Maya 裁定。');
    expect(i18n.t('activity.decision.waitingOn', { names: 'Bea Ruiz和周屿' })).toBe('等待 Bea Ruiz和周屿裁定。');
    expect(i18n.t('activity.decision.ruled', { by: '周屿', value: '批准' })).toBe('周屿已裁定：批准');
    expect(i18n.t('activity.decision.ruled', { by: 'Maya', value: '批准' })).toBe('Maya 已裁定：批准');
    expect(i18n.t('activity.decision.handBack.agentFor', { owner: '周屿', agent: 'Wren' })).toBe('周屿的 Wren');
    expect(i18n.t('activity.decision.handBack.agentFor', { owner: 'Maya', agent: '小助手' })).toBe('Maya 的小助手');
    expect(i18n.t('activity.decision.handBack.historyPeople', { requester: 'Maya', reviewer: '周屿' }))
      .toBe('Maya 提出需求，周屿负责审核。');
    expect(i18n.t('activity.decision.handBack.overdueToldBoth', { reviewer: 'Dan', requester: '周屿' }))
      .toBe('已通知 Dan 和周屿');
    expect(i18n.t('activity.decision.handBack.stepPlanSent', { name: 'Dan' })).toBe('方案已交给 Dan 审核');
  });

  it('in English, the names read as before', async () => {
    await i18n.changeLanguage('en');
    expect(i18n.t('activity.decision.waitingOn', { names: '周屿' })).toBe('Waiting on 周屿 to decide.');
    expect(i18n.t('activity.decision.ruled', { by: 'Maya', value: 'Approve' })).toBe('Maya ruled: Approve');
  });
});

// The formatter adds the space, so a template that also holds one would print
// two. Every gap placeholder in the zh catalog sits with no space beside it,
// and names a side the formatter knows.
describe('the zh catalog writes gap placeholders the way the formatter expects', () => {
  type Tree = { [key: string]: string | Tree };
  const flatten = (tree: Tree, prefix = ''): Array<[string, string]> => Object.entries(tree).flatMap(([key, value]) => {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    return typeof value === 'string' ? [[fullKey, value] as [string, string]] : flatten(value, fullKey);
  });
  const zh = flatten(JSON.parse(fs.readFileSync(path.join(__dirname, '../locales/zh-CN.json'), 'utf8')));
  const GAP = /(\s?)\{\{\s*[a-zA-Z]+\s*,\s*gap(?:\(([^)]*)\))?\s*\}\}(\s?)/g;
  const uses = zh.flatMap(([key, value]) => [...value.matchAll(GAP)].map((match) => ({ key, match })));

  it('has gap placeholders to check', () => {
    expect(uses.length).toBeGreaterThanOrEqual(16);
  });

  it('never puts a space beside one', () => {
    expect(uses.filter(({ match }) => match[1] || match[3]).map(({ key }) => key)).toEqual([]);
  });

  it('names only start or end as a side', () => {
    const bad = uses.filter(({ match }) => match[2] !== undefined && !/^\s*side:\s*(start|end)\s*$/.test(match[2]));
    expect(bad.map(({ key }) => key)).toEqual([]);
  });

  it('is applied by the app\'s i18n instance (a missing formatter prints the name unspaced)', async () => {
    await i18nReady;
    await i18n.changeLanguage('zh-CN');
    try {
      expect(i18n.t('activity.decision.waitingOn', { names: 'Maya' })).toContain(' Maya ');
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

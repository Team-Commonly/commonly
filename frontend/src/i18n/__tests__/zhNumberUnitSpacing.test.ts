import fs from 'fs';
import path from 'path';

// zh-CN spacing around numerals, in both directions. Two rulings, one rule.
//
// TASK-179 (2026-09-27): zh writes a number and its unit together —
// 「24小时」, 「{{n}}天前」 — which is also what the browser's own zh-CN
// Intl.RelativeTimeFormat and NumberFormat produce (ux-lead's 75076). The catalog
// was 31 values the other way, so the convention gets a guard rather than a
// reviewer's eye.
//
// TASK-180 (2026-09-28 — "Apply the rule, both sides"):
// the same rule applies to every numeral next to hanzi, not only to the unit case.
// 159 further spaces were closed across 103 values.
//
// Which placeholders count as numerals is the load-bearing question, and it CANNOT
// be decided from this catalog: ``{{agents}}`` is a count in `yourTeam.head.meta_other`
// and a name list joined with ' and ' in `inspector.workspace.nothingWorking_other`.
// A first cut of the sweep declared `agents` a numeral by name and closed
// 「Scout 可以使用」 in the Tools panel; `ConnectorsPage.tools.test.tsx` caught it. So the
// default is opaque, the numeral names are declared here, and the coverage test
// below makes a new interpolation fail rather than inherit whichever silence looks
// convenient.
const NUMERAL_PLACEHOLDERS = [
  // bare numbers, or numbers formatted with grouping separators (Intl.NumberFormat)
  'count', 'formattedCount', 'uses', 'maxUses', 'complete', 'total', 'attempt', 'length',
  'revision', 'position', 'cap', 'used', 'turns', 'notes', 'days', 'signups', 'active',
  'working', 'needsYou', 'minutes', 'calls', 'number', 'tokens', 'bytes', 'shown',
  // the Connectors drawer and header (F321): how many tools write, how many are connected.
  'writes', 'connected',
  // landing.actions.starCountAria: a compact GitHub star count (Intl.NumberFormat).
  'stars',
  // harness.answeredIn: a reply's measured duration in seconds.
  'seconds',
  // a formatted duration, closed because the ruling names this key explicitly:
  // tools.budgetWindow renders 「每1小时可调用5次」
  'window',
];

// A name, a date, a formatted duration, or an unproven value. The ruling keeps the
// space wherever hanzi meets one of these. `age` and `time` are durations from a
// formatter (relativeTime / timeAgo), not bare numbers, so they are not the
// subject of this rule — neither is `projects`, whose value no consumer in the
// shell proves either way.
const OPAQUE_PLACEHOLDERS = [
  'version',
  'age', 'by', 'pod', 'email', 'provider', 'podName', 'creator', 'date', 'agentName',
  'name', 'second', 'first', 'last', 'handle', 'author', 'affiliations', 'username', 'code',
  'label', 'taskId', 'agent', 'machine', 'time', 'section', 'platform', 'projects',
  'connector', 'user', 'workspace', 'channel', 'tool', 'tools', 'member', 'agents', 'os',
  // common.aboutPage receives a page title, currently Latin, not a count.
  'adapter', 'title',
  'holder', 'actor',
  // agentByo.listen.repo.saved receives the npx command that runs the CLI (F570), not a count.
  'cli',
  // approvalCard.runRequest.asked names the person who asked the agent (F371).
  'requester',
  // attentionText.agentDarkDetail names the person waiting on an offline agent (F783).
  'who',
  // board.card.needs names the task a blocked card waits on (TASK-123), not a count.
  'dep',
  // board.detail.agentFor names the person an agent holding a task belongs to (F402).
  'owner',
  // activity.decision.handBack.historyPeople names the person who reviews a hand-back (F687).
  'reviewer',
  // podChat.askCost.approvesFirst names the person who approves others' asks (F781).
  'approver',
  // agentHealth.status.offlineSince: a formatted time (13:05) or date (11月10日), not a count.
  'when',
  // Runtime ownership names the visible blocking Pods and installers.
  'blockers', 'harness', 'effort', 'model',
  // harness.unsupportedInOpenPods names the version that works ("Goose 1.59.0").
  'works',
  // runTrace.served names the requested and the answering model groups.
  'requested', 'served',
  // attentionText.modelOutageDetail names the model group that fails (F853).
  'service',
  // runTrace.call inserts the opaque PG call ID, not a number.
  'id',
  // approvalCard.toolCall.verb names the branch a PR write lands on.
  'head',
  // tools.repoConnect.picked* names the owner/repo being connected.
  'repository',
  // podChat.claimRun.label names the first and last task of a claim run (Latin task ids).
  'last',
  // tools.byo.*adapterUnsupported names the grant harnesses as a list
  // ("Claude Code、Codex 或 OpenCode", grantHarnessNames): Latin at both ends.
  'harnesses',
  // agentByo.machine.signedOut and controls.signedOutRow name the harness's own
  // command ("claude", "codex") to run on that computer (F458).
  'command',
  // activity.decision.waitingOn names the people an open card waits on, as a
  // list ("Bea Ruiz和Dan"), not a count (F709). Since F723 it is written
  // `{{names, gap}}` (the zh-only formatter in i18n/cjkGap.ts spaces it by the
  // name's own edges), which this guard's placeholder pattern doesn't match;
  // the entry stays for any plain `{{names}}` a new string brings.
  'names',
  // agentByo.machine.moveHarnessDiffers names the harness stored for an agent
  // and the one it listens with ("Codex", "Claude Code"), not counts (F706).
  'stored', 'listening',
  // inspector.workspace.work.overlap names the files two agents both changed (F657).
  'paths',
];

// The exception runs the safe way: a name that is usually opaque and is a number
// here, named by key. `agents` is a count in yourTeam.head.meta (counts.agents) and
// a name list in the inspector, so it cannot be declared for the catalog as a whole.
// `on`, `available` and `n` are counts in the Connectors page strings (the tile
// grid meta line and the "+N off" toggle), but opaque elsewhere.
const NUMERAL_BY_KEY: Array<[string, string]> = [
  ['yourTeam.head.meta_other', 'agents'],
  ['connectors.meta', 'on'],
  ['connectors.meta', 'available'],
  ['connectors.metaConnected', 'on'],
  ['connectors.metaConnected', 'available'],
  ['connectors.offCount', 'n'],
];

// A digit is this rule's numeral only when it stands alone, and that is a question
// about the TOKEN the digit sits inside, so it has two halves. `Apache-2.0 许可` and
// `D1 回访` keep their space because a Latin letter precedes the digits;
// `该文件超过 256KB` keeps it because a Latin unit FOLLOWS them. The ruling keeps the
// space wherever hanzi meets a Latin word or unit, and `256KB` is a Latin unit. The
// trailing half was found by sprint-review's gate at c66396a5 — the first cut of this
// guard tested only the preceding character, so it mandated 「超过256KB」 while
// mandating 「256KB 的」 four characters later. Measured: 1 instance in the catalog,
// and it was spaced before this sweep touched it.
const INSIDE_LATIN_TOKEN = /[A-Za-z0-9._-]/;
const LATIN_FOLLOWS_DIGITS = /[A-Za-z]/;

const UNITS = ['分钟', '小时', '个月', '天', '周', '月', '年', '秒'];
const AMOUNT = String.raw`(?:\d+|\{\{[a-zA-Z]+\}\})`;
const spacedAmount = new RegExp(`${AMOUNT} +(?=(?:${UNITS.join('|')}))`);
const attachedAmount = new RegExp(`${AMOUNT}(?=(?:${UNITS.join('|')}))`);

type Tree = { [key: string]: string | Tree };

const flatten = (tree: Tree, prefix = ''): Array<[string, string]> => Object.entries(tree).flatMap(([key, value]) => {
  const fullKey = prefix ? `${prefix}.${key}` : key;
  return typeof value === 'string' ? [[fullKey, value] as [string, string]] : flatten(value, fullKey);
});

const zhValues = flatten(JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'locales', 'zh-CN.json'), 'utf8'),
));

type Boundary = { side: 'before' | 'after'; insertion: string; precededBy: string; followedBy: string };

// Every place a numeral is separated from a hanzi by spaces. Both sides are
// collected and each carries the insertion's name and the characters on either side
// of it, because `2.0`, `Apache-2.0` and `256KB` are the same digits with different
// answers.
const boundaryEvents = (value: string): Boundary[] => {
  const events: Boundary[] = [];
  const numeral = String.raw`(?:\d[\d,.]*|\{\{[a-zA-Z]+\}\})`;
  const name = (token: string) => (token.startsWith('{{') ? token.slice(2, -2) : 'DIGIT');
  for (const match of value.matchAll(new RegExp(`([\\u4e00-\\u9fff]) +(?=(${numeral}))`, 'g'))) {
    // The numeral is a lookahead, so it is not in match[0]: it starts where the
    // match ends and the character after it is what says whether it is a token.
    const end = match.index + match[0].length + match[2].length;
    events.push({
      side: 'after', insertion: name(match[2]), precededBy: match[1], followedBy: value[end] || '',
    });
  }
  for (const match of value.matchAll(new RegExp(`(${numeral}) +(?=[\\u4e00-\\u9fff])`, 'g'))) {
    const end = match.index + match[1].length;
    events.push({
      side: 'before',
      insertion: name(match[1]),
      precededBy: match.index === undefined ? '' : value[match.index - 1] || '',
      followedBy: value[end] || '',
    });
  }
  return events;
};

const isNumeral = (key: string, event: Boundary): boolean => {
  if (event.insertion === 'DIGIT') {
    return !INSIDE_LATIN_TOKEN.test(event.precededBy)
      && !LATIN_FOLLOWS_DIGITS.test(event.followedBy);
  }
  if (NUMERAL_BY_KEY.some(([prefix, placeholder]) => key.startsWith(prefix) && placeholder === event.insertion)) return true;
  return NUMERAL_PLACEHOLDERS.includes(event.insertion);
};

const offenders = (side: 'before' | 'after'): string[] => zhValues.flatMap(([key, value]) => (
  boundaryEvents(value)
    .filter((event) => event.side === side && isNumeral(key, event))
    .map((event) => `${key} [${event.insertion}]`)
));

describe('zh-CN number and unit spacing', () => {
  it('never separates a number from its unit', () => {
    expect(zhValues.filter(([, value]) => spacedAmount.test(value)).map(([key]) => key)).toEqual([]);
  });

  it('never separates a hanzi from the numeral that follows it', () => {
    // 「在过去 {{days}}天」 → 「在过去{{days}}天」
    expect(offenders('after')).toEqual([]);
  });

  it('never separates a numeral from the hanzi that follows it', () => {
    // 「{{count}} 条更新」 → 「{{count}}条更新」
    expect(offenders('before')).toEqual([]);
  });

  it('declares every placeholder that reaches a boundary, so a new one cannot be exempt', () => {
    // The test that keeps the two lists honest: a placeholder that is neither
    // declared a numeral nor declared opaque fails here, which forces a call-site
    // read instead of letting a new interpolation inherit silence. Without it the
    // guard is green for any name it has not been taught.
    const declared = [...NUMERAL_PLACEHOLDERS, ...OPAQUE_PLACEHOLDERS];
    const undeclared = Array.from(new Set(zhValues.flatMap(([key, value]) => (
      boundaryEvents(value).map((event) => (
        NUMERAL_BY_KEY.some(([prefix, placeholder]) => key.startsWith(prefix) && placeholder === event.insertion)
          ? ''
          : event.insertion
      ))
    )))).filter((insertion) => insertion !== '' && insertion !== 'DIGIT' && !declared.includes(insertion));
    expect(undeclared).toEqual([]);
    expect(declared.length).toBeGreaterThan(40);
  });

  it('keeps the space wherever hanzi meets a Latin word, measured against the catalog', () => {
    // The ruling's other half, and what stops the fix above from generalising into
    // "delete every space": 242 values space a hanzi↔Latin boundary and 0 do not,
    // so it is pinnable. It is also the reason {{age}} and {{time}} are exempt —
    // a formatter's duration is not a bare numeral.
    //
    // The Latin side is TWO classes, and the second one is the half this test was
    // blind to until c66396a5: a Latin word (`GitHub`) and a Latin unit (`256KB`) —
    // the second begins with digits, so a `[A-Za-z]{2,}` predicate cannot see it.
    // Measured on this catalog: 218 + 147 letter-led, 1 + 1 digit-led, 0 unspaced in
    // every arm.
    const letterLed = '[A-Za-z]{2,}';
    const digitLed = '\\d[\\d,.]*[A-Za-z][A-Za-z0-9]*';
    // Each class carries its OWN probe, because a single hand-written pair cannot
    // exercise both predicates: the letter-led regex cannot match `256KB` at all, so
    // using it as the probe for both arms reports the digit-led half as blind.
    for (const [latin, probe] of [[letterLed, 'GitHub'], [digitLed, '256KB']]) {
      const unspaced = new RegExp(`[\\u4e00-\\u9fff](?=${latin})|(?<=${latin})[\\u4e00-\\u9fff]`);
      const spaced = new RegExp(`[\\u4e00-\\u9fff] +(?=${latin})|(?<=${latin}) +[\\u4e00-\\u9fff]`);
      expect(zhValues.filter(([, value]) => unspaced.test(value)).map(([key]) => key)).toEqual([]);
      // Non-vacuity, per class and per direction: each predicate has to find its own
      // shape, or the assertion above is satisfied by a regex that matches nothing.
      expect(unspaced.test(`超过${probe}`)).toBe(true);
      expect(unspaced.test(`超过 ${probe}`)).toBe(false);
      expect(spaced.test(`超过 ${probe}`)).toBe(true);
      expect(spaced.test(`${probe} 的导入上限`)).toBe(true);
      expect(zhValues.filter(([, value]) => spaced.test(value)).length).toBeGreaterThan(0);
    }
    // and the catalog still holds whole classes of both, so a green run means "none
    // left" rather than "nothing scanned".
    const anyLatin = new RegExp(`[\\u4e00-\\u9fff] +(?=${letterLed}|${digitLed})`);
    expect(zhValues.filter(([, value]) => anyLatin.test(value)).length).toBeGreaterThan(200);
  });

  it('attaches a percent sign to the hanzi after it, the same way as a unit', () => {
    // The render-gate call on this PR: the
    // `%` belongs to its numeral, so `{{attachRate}}%` closes to hanzi exactly like
    // `{{days}}天` does. Measured as the class before patching the instance, since a
    // one-key fix that leaves siblings is how the `256KB` defect happened: this is the
    // ONLY `%` in the catalog, one value, four events — instance and class coincide.
    //
    // Deliberately NOT swept and counted here so they read as a boundary rather than an
    // omission: `·` separates clauses (19 values / 21 events space it) and `—` likewise
    // (31 / 31). They are separators, not a numeral's unit, so the `%` reasoning does
    // not transfer and nothing here asserts either way.
    const spacedPct = /%[ \u00a0]+[\u4e00-\u9fff]/;
    const attachedPct = /%[\u4e00-\u9fff]/;
    expect(zhValues.filter(([, value]) => spacedPct.test(value)).map(([key]) => key)).toEqual([]);
    // Non-vacuity, both directions and both numeral forms, or the line above would be
    // satisfied by a pattern that matches nothing at all.
    expect(spacedPct.test('36% 挂载')).toBe(true);
    expect(attachedPct.test('36%挂载')).toBe(true);
    expect(spacedPct.test('{{attachRate}}% 挂载')).toBe(true);
    expect(attachedPct.test('{{attachRate}}%挂载')).toBe(true);
    // …and it must NOT fire where a Latin word follows the `%`: that space stays, the
    // same other half of the rule the Latin test above defends.
    expect(spacedPct.test('{{rate}}% Growth')).toBe(false);
    // and the catalog still holds the attached form, so green means "none left".
    expect(zhValues.filter(([, value]) => attachedPct.test(value)).length).toBeGreaterThan(0);
  });

  it('is not green because the detector matches nothing', () => {
    // Vacuity control. The same detector has to be able to fire — on a hand-written
    // spaced pair and on the attached pairs this catalog does contain — or the test
    // above would pass just as well if the regex were blind, which is the failure it
    // cannot otherwise report (TASK-164's null==null pass was this shape).
    expect(spacedAmount.test('24 小时')).toBe(true);
    expect(spacedAmount.test('24小时')).toBe(false);
    expect(attachedAmount.test('24小时')).toBe(true);
    expect(zhValues.filter(([, value]) => attachedAmount.test(value)).length).toBeGreaterThan(0);

    // The same control for the TASK-180 detectors. It has to show four things: that
    // they fire on the shape, that each declared exemption is what suppresses them
    // (not a blind pattern), that the by-key exception is load-bearing, and that a
    // digit inside a Latin token is not a numeral — the last one being a real
    // false close the first cut made to `landing.footer.copyright`.
    const found = (key: string, value: string) => boundaryEvents(value)
      .filter((event) => isNumeral(key, event)).length;
    expect(found('podChat.thread.moreReplies', '还有 {{count}} 项')).toBe(2);
    expect(found('agentProfile.pods.activeAgo', '活跃于 {{time}}')).toBe(0);
    expect(found('inspector.workspace.nothingWorking_other', '没有需要你处理的事项。{{agents}} 正在工作。')).toBe(0);
    expect(found('yourTeam.head.meta_other', '{{agents}} 个智能体 · {{working}} 个工作中')).toBe(2);
    expect(found('landing.footer.copyright', '代码采用 Apache-2.0 许可')).toBe(0);
    expect(found('adminAnalytics.funnel.table.returnedD1', 'D1 回访')).toBe(0);
    // The trailing half of the same rule, and the value it was found on: `KB` is a
    // Latin unit, so the digits are not a numeral and the space stays. Without this
    // the guard mandates a two-convention string (「超过256KB 的」) and reds anyone who
    // fixes it.
    expect(found('agentByo.errors.fileTooLarge', '该文件超过 256KB 的导入上限——请精简。')).toBe(0);
    // and the mirror, so the arm above cannot pass by suppressing the detector: a
    // numeral whose unit IS hanzi still closes.
    expect(found('billing.freeNote', '保留 30天')).toBe(1);
    expect(found('auth.reset.errors.tooShort', '密码至少需要 8 个字符。')).toBe(2);
    // and the catalog still holds events on both sides for the detectors to find, so
    // a green run means "none left" rather than "nothing scanned".
    expect(zhValues.filter(([, value]) => boundaryEvents(value).some((e) => e.side === 'before')).length)
      .toBeGreaterThan(0);
    expect(zhValues.filter(([, value]) => boundaryEvents(value).some((e) => e.side === 'after')).length)
      .toBeGreaterThan(0);
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import * as judge from '../lib/judge.mjs';

const { aboutMessage, aboutTask, gapsOf, judgeWhole, summarize, toldAndOnce } = judge;

const received = (...events) => new Map(events.map((event, i) => [String(i), { event }]));
const wake = (payload, extra = {}) => ({ type: 'message.posted', payload, ...extra });
const about = aboutTask(['TASK-001', 'kill test ab12']);

test('one wake about the task is what was owed', () => {
  for (const payload of [{ taskId: 'TASK-001' }, { content: 'finished: TASK-001, go on' }, { content: 'and "kill test ab12" too' }]) {
    const { told, once } = toldAndOnce(received(wake(payload)), about);
    assert.deepEqual([told.verdict, once.verdict], ['kept', 'kept']);
  }
});
test('a digest, or a wake about another task, is not', () => {
  for (const event of [wake({ taskId: 'TASK-001', boardDigest: true }), wake({ taskId: 'TASK-001' }, { deliveryMode: 'digest' }), wake({ content: 'TASK-0011' })]) {
    assert.equal(toldAndOnce(received(event), about).told.verdict, 'broken');
  }
});
test('a reminder does not rescue a lost wake, and is no duplicate', () => {
  const reminder = wake({ content: 'TASK-001 is still open', assignedTaskWake: true });
  const { told } = toldAndOnce(received(reminder), about);
  assert.deepEqual([told.wakes, told.reminders, told.verdict, told.missing], [0, 1, 'broken', 'the wake never came, only a reminder']);
  const both = toldAndOnce(received(reminder, wake({ taskId: 'TASK-001' })), about);
  assert.deepEqual([both.told.verdict, both.once.verdict, both.once.reminders], ['kept', 'kept', 1]);
});
test('a wake can carry a message in several ways', () => {
  const matches = aboutMessage([7], 'kill test ab12');
  for (const payload of [{ messageId: 7 }, { messageId: '7' }, { messageId: '6', coalesced: [{ messageId: '7' }] }, { content: 'From @x, message 7: hi' }, { content: 'they said "kill test ab12"' }]) {
    assert.ok(matches(wake(payload)), JSON.stringify(payload));
  }
  for (const payload of [{ messageId: '77' }, { content: '7 new messages' }, { coalesced: [{ messageId: '8' }] }]) assert.ok(!matches(wake(payload)), JSON.stringify(payload));
});
test('the same news under a second id is a duplicate; other words are not for the test to judge', () => {
  const task = (...texts) => toldAndOnce(received(...texts.map((content) => wake({ taskId: 'TASK-001', content }))), about).once;
  assert.deepEqual([task('a', 'a').verdict, task('a', 'a').missing], ['broken', 'the same news came under another event id']);
  for (const once of [task('a', 'b'), task(undefined, undefined)]) assert.deepEqual([once.verdict, once.doubt], [null, true]);
  // A message is one piece of news, whatever the wake says about it and whatever it was joined to.
  const message = (...payloads) => toldAndOnce(received(...payloads.map(wake)), aboutMessage([7], 'x1')).once.verdict;
  assert.equal(message({ messageId: 7, content: 'a' }, { messageId: '7', content: 'b' }), 'broken');
  assert.equal(message({ messageId: 7 }, { messageId: '8', coalesced: [{ messageId: '7' }] }), 'broken');
  assert.equal(message({ messageId: 7 }, { content: 'you missed "x1"' }), null);
  assert.equal(message({ messageId: 7 }, { messageId: 7, assignedTaskWake: true }), 'kept');
});
test('at risk: after the change, before what it owes was saved', () => {
  const { atRisk, eventFor, chatLine } = judge;
  const line = (ms, key, extra = {}) => ({ t: 'done', ok: true, ms, key, req: 'r', ...extra });
  const event = (ms, extra) => line(ms, 'mongo:agentevents:insert:1', extra);
  const cut = { t: 'kill', ms: 10, req: 'r' };
  const wakes = (lines, came = true) => atRisk(lines, cut, eventFor('b'), came);
  assert.equal(wakes([event(20, { agent: 'b', req: null })]), true);
  assert.equal(wakes([event(5, { agent: 'b' }), event(20, { agent: 'b' })]), false);
  // Somebody else's event, or a quiet line, isn't the one that is owed.
  assert.equal(wakes([event(5, { agent: 'c' }), event(6, { agent: 'b', digest: true }), event(20, { agent: 'b' })]), true);
  // The log can't tell: an event without a name, one joined to a waiting one, or none seen at all.
  assert.equal(wakes([event(5), event(20, { agent: 'b' })]), false);
  assert.equal(wakes([line(5, 'mongo:agentevents:update:1', { agent: 'b', changed: 1 }), event(20, { agent: 'b' })]), false);
  assert.equal(wakes([line(5, 'mongo:agentevents:update:1', { agent: 'b', changed: 0 }), event(20, { agent: 'b' })]), true);
  assert.equal(wakes([line(5, 'mongo:agentevents:update:1', { req: null, changed: 1 }), event(20, { agent: 'b' })]), true);
  assert.equal(wakes([]), false);
  // Sent before the kill and not confirmed: still at risk, though it was saved after all.
  const sent = { t: 'sent', n: 4, ms: 9, req: 'r', key: 'mongo:agentevents:insert:1', agent: 'b' };
  assert.equal(wakes([sent]), true);
  assert.equal(wakes([sent, event(9, { n: 4, agent: 'b' })]), false);
  // It never came at all: then it surely wasn't saved.
  assert.equal(wakes([], false), true);
  // As in the run that started this: the line was saved before each kill.
  assert.equal(atRisk([line(5, 'pg:messages:insert:1')], cut, chatLine, true), false);
  assert.equal(atRisk([line(20, 'pg:messages:insert:1', { req: null })], cut, chatLine, true), true);
  assert.equal(atRisk([event(20, { agent: 'b' })], undefined, eventFor('b'), true), false);
});
test('the same line twice is one too many; other words are not for the test to judge', () => {
  const verdicts = (...texts) => { const { told, once } = judge.judgeLines(texts); return [told.verdict, once.verdict, Boolean(once.doubt)]; };
  assert.deepEqual(verdicts(), ['broken', null, false]);
  assert.deepEqual(verdicts('a'), ['kept', 'kept', false]);
  assert.deepEqual(verdicts('a', 'b'), ['kept', null, true]);
  assert.deepEqual(verdicts('a', 'b', 'a'), ['kept', 'broken', false]);
});
test('kills between two things that are saved side by side', () => {
  const done = (key) => ({ t: 'done', ok: true, key });
  const apart = { first: 'mongo:agentevents:insert', then: 'pg:messages:insert:1' };
  const [line, one, two] = [done('pg:messages:insert:1'), done('mongo:agentevents:insert:1'), done('mongo:agentevents:insert:2')];
  assert.deepEqual(gapsOf([line, one, two], [one, line], apart).filter((gap) => gap.apart), [
    { at: 'after:mongo:agentevents:insert:1 before:pg:messages:insert:1', required: true, apart: true },
    { at: 'after:mongo:agentevents:insert:2 before:pg:messages:insert:1', required: false, apart: true },
  ]);
  assert.deepEqual(gapsOf([line], [line], apart).filter((gap) => gap.apart), []);
});
test('a gap that names its own number of kills needs that many', () => {
  const one = (gap, repeats) => ({ rule: 'r', part: 'p', action: 'a', variant: 'v', gap, required: true, repeats, landed: gap !== null, saved: true, atRisk: true, verdict: 'kept' });
  const verdict = (n, repeats) => summarize([one(null), ...Array.from({ length: n }, () => one('x', repeats))], { repeats: 3 })[0].verdict;
  assert.deepEqual([verdict(3), verdict(2), verdict(9, 10), verdict(10, 10)], ['kept', 'not tested', 'not tested', 'kept']);
});
test('the kill right after an action\'s own write, and the agents with a held wake', () => {
  const line = (key, extra) => ({ t: 'done', ok: true, key, ...extra });
  const lines = [line('mongo:users:update:1'), line('mongo:tasks:update:1', { ok: false }), line('mongo:tasks:update:2', { changed: 0 }), line('mongo:tasks:update:3', { changed: 1 })];
  assert.equal(judge.ownGap(lines, 'mongo:tasks:update'), 'after:mongo:tasks:update:3');
  assert.equal(judge.ownGap(lines, 'mongo:tasks:insert'), null);
  const event = (agent, extra) => line('mongo:agentevents:insert:1', { agent, held: true, ...extra });
  assert.deepEqual([...judge.heldAgents([event('a'), event('b', { held: undefined }), event('c', { ok: false })])], ['a']);
  // Sent and never answered: the database may have saved it all the same. Refused is refused.
  const sent = (agent, n, extra) => event(agent, { t: 'sent', pid: 1, req: 'r', n, ...extra });
  const answered = (agent, n, ok) => event(agent, { pid: 1, req: 'r', n, ok });
  assert.deepEqual([...judge.heldAgents([sent('d', 1), sent('e', 2), answered('e', 2, false), sent('f', 2, { pid: 2 })])], ['d', 'f']);
});
test('a half-saved change names what is missing', () => {
  assert.equal(judgeWhole({ status: true, result: false }).missing, 'saved without: result');
});
test('gaps come from both runs; a write seen once is optional', () => {
  const done = (key, ok = true) => ({ t: 'done', key, ok });
  assert.deepEqual(gapsOf([done('a'), done('x', false), done('b')], [done('a')]), [
    { at: 'before', required: true }, { at: 'after:a', required: true }, { at: 'after:b', required: false }]);
  assert.deepEqual(gapsOf([], []), []);
});

const base = { rule: '10', part: 'told', action: 'create', variant: 'new' };
const control = { ...base, gap: null, landed: false, verdict: 'kept' };
const kill = (gap, verdict, landed = true, required = true) => ({ ...base, gap, landed, saved: gap !== 'before', atRisk: gap !== 'before', verdict, required, missing: verdict === 'broken' ? 'lost' : undefined });
const verdictOf = (results, repeats = 1) => summarize(results, { repeats })[0];

test('kept needs every gap reached', () => {
  assert.equal(verdictOf([control, kill('before', 'kept'), kill('after:a', 'kept')]).verdict, 'kept');
  assert.equal(verdictOf([control, kill('before', 'kept'), kill('after:a', null, false)]).verdict, 'not tested');
  assert.equal(verdictOf([control, kill('before', 'kept')], 3).verdict, 'not tested');
  assert.equal(verdictOf([control]).verdict, 'not tested');
  assert.equal(verdictOf([kill('before', 'kept')]).verdict, 'not tested');
});
test('kept needs a kill that put the rule at risk, in both modes', () => {
  // Every gap reached, every kill landed, all of them too early.
  for (const gap of ['before', 'random']) {
    const row = verdictOf([control, { ...kill(gap, 'kept'), saved: false, atRisk: false }]);
    assert.deepEqual([row.verdict, row.killsLanded, row.killsSaved], ['not tested', 1, 0]);
    assert.match(row.missing, /after something was saved/);
  }
  assert.equal(verdictOf([control, { ...kill('before', 'broken'), saved: false }]).verdict, 'broken');
});
test('a kill after what is owed was saved proves nothing, in either mode', () => {
  const late = { ...kill('after:a', 'kept'), atRisk: false };
  for (const random of [false, true]) {
    const [row] = summarize([control, late], { repeats: 1, random });
    assert.deepEqual([row.verdict, row.killsSaved, row.killsAtRisk], ['not tested', 1, 0]);
    const [good] = summarize([control, late, kill('after:a', 'kept')], { repeats: 1, random });
    assert.deepEqual([good.verdict, good.killsAtRisk], [random ? 'nothing lost' : 'kept', 1]);
  }
});
test('a run in which no wake was held keeps a rule from being called kept, but hides no loss', () => {
  const none = { ...control, noneHeld: true };
  for (const random of [false, true]) {
    const [row] = summarize([control, none, kill('after:a', 'kept')], { repeats: 1, random });
    assert.deepEqual([row.verdict, row.missing], ['not tested', 'the server held no wake']);
    const lost = [none, control, kill('after:a', 'broken')];
    assert.equal(summarize(lost, { repeats: 1, random })[0].verdict, 'broken');
    assert.equal(judge.killsOf(lost).create.lost, 1);
  }
  assert.equal(verdictOf([control, { ...none, verdict: 'broken' }, kill('after:a', 'kept')]).verdict, 'broken (without a kill)');
  assert.deepEqual([[none], [none, control]].map(judge.worthKilling), [false, true]);
});
test('a landed kill without a verdict keeps a rule from being called kept, in either mode', () => {
  const results = [control, kill('after:a', 'kept'), { ...kill('after:b', null), missing: 'why' }];
  for (const random of [false, true]) {
    const [row] = summarize(results, { repeats: 1, random });
    assert.deepEqual([row.verdict, row.missing, row.doubt], ['not tested', 'why', true]);
  }
  // It doesn't hide what another kill broke.
  assert.equal(verdictOf([...results, kill('after:a', 'broken')]).verdict, 'broken');
});
test('a row that is decided by the run without a kill still counts its kills', () => {
  for (const verdict of ['broken', null]) {
    const row = verdictOf([{ ...control, verdict }, kill('before', 'kept'), { ...kill('after:a', 'kept'), atRisk: false }, kill('after:b', 'kept')]);
    assert.deepEqual([row.killsLanded, row.killsSaved, row.killsAtRisk], [3, 2, 1]);
  }
});
test('one run that can\'t be told keeps a rule from being called kept', () => {
  const row = verdictOf([control, kill('after:a', 'kept'), { ...kill('after:a', null), doubt: true, missing: 'why' }]);
  assert.deepEqual([row.verdict, row.missing, row.killsAtRisk], ['not tested', 'why', 1]);
});
test('a case that can\'t be cut at the right moment says why', () => {
  assert.equal(verdictOf([{ ...control, noKill: 'its own write comes last' }]).missing, 'its own write comes last');
});
test('an optional write that was not reached is named, not judged', () => {
  const row = verdictOf([control, kill('before', 'kept'), kill('after:a', 'kept'), kill('after:b', null, false, false)]);
  assert.equal(row.verdict, 'kept');
  assert.deepEqual(row.sometimesWritten, ['after:b']);
});
test('one broken gap breaks the rule and is named', () => {
  const row = verdictOf([control, kill('before', 'kept'), kill('after:a', 'broken')]);
  assert.equal(row.verdict, 'broken');
  assert.deepEqual(row.brokenGaps, ['after:a (1 of 1)']);
});
test('a kill that did not land never counts, whatever was seen', () => {
  assert.equal(verdictOf([control, kill('after:a', 'broken', false)]).verdict, 'not tested');
});
test('broken without a kill says so, and its gaps are not tested', () => {
  const row = verdictOf([{ ...control, verdict: 'broken', missing: 'lost' }, kill('before', 'kept')]);
  assert.equal(row.verdict, 'broken (without a kill)');
  assert.equal(row.gaps, 'not tested');
});

test('"once" is not claimed when no wake came, killed or not', () => {
  assert.equal(toldAndOnce(received(), about, { killed: true }).once.verdict, null);
});

test('a person\'s activity: new items that name the task, once per place', async () => {
  const { judgeActivity } = await import('../lib/judge.mjs');
  const item = (place, id, text) => ({ place, id, text });
  const names = ['kill test ab12', 'TASK-1'];
  const verdicts = (items, before = []) => { const r = judgeActivity(items, before, names); return [r.told.verdict, r.once.verdict]; };
  assert.deepEqual(verdicts([]), ['broken', null]);
  assert.deepEqual(verdicts([item('feed', '1', 'TASK-1 done')], ['feed/1']), ['broken', null]);
  assert.deepEqual(verdicts([item('feed', '1', 'TASK-12 done')]), ['broken', null]);
  assert.deepEqual(verdicts([item('feed', '1', '"TASK-1" done'), item('waiting for you', '1', 'kill test ab12')]), ['kept', 'kept']);
  assert.deepEqual(verdicts([item('feed', '1', 'TASK-1 done'), item('feed', '2', 'TASK-1 done')]), ['kept', 'broken']);
  assert.deepEqual(verdicts([item('feed', '1', 'TASK-1 done'), item('feed', '2', 'TASK-1 has news')]), ['kept', null]);
});
test('a case with nothing to cut is judged by its runs without a kill', () => {
  assert.equal(verdictOf([{ ...control, nothingToCut: true }]).verdict, 'kept (no kill in this case)');
});
test('parts are put together, and a failed or missing part is said', async () => {
  const { merge, toMarkdown } = await import('../lib/report.mjs');
  const part = (shard, faulty) => ({ mode: 'gaps', shard, faulty, rows: [{ rule: `rule ${shard}`, verdict: 'kept' }] });
  assert.equal(merge([part('1/2', null), part('2/2', null)], 2).rows.length, 2);
  assert.equal(merge([part('1/2', null), part('2/2', null)], 2).faulty, null);
  const one = toMarkdown(merge([part('1/3', null), part('2/3', 'no start')], 3));
  assert.match(one, /part 2\/3: no start/);
  assert.match(one, /1 of 3 parts sent no report/);
  assert.match(one, /rule 1\/3/);
  assert.doesNotMatch(one, /rule 2\/3/);
});
test('a table cell cannot be broken out of', async () => {
  const { toMarkdown } = await import('../lib/report.mjs');
  const table = toMarkdown({ mode: 'gaps', rows: [{ rule: 'a\\|b\nc', verdict: 'kept' }] });
  assert.ok(table.includes('| a\\\\\\|b c |'), table);
});

test('the report says whose event came before the kill', async () => {
  const { cutAfterEventOf } = await import('../lib/judge.mjs');
  const names = { x: 'b2', y: 'b1, the assigned agent' };
  // The digest line of b2 is saved while b1's wake is still being prepared.
  const lines = [
    { t: 'done', key: 'mongo:agentevents:insert:1', agent: 'x', changed: 1 },
    { t: 'done', key: 'mongo:agentevents:update:1', agent: 'y', changed: 0 },
    { t: 'done', key: 'mongo:tasks:update:1', changed: 1 },
  ];
  const after = (key) => cutAfterEventOf([...lines, { t: 'kill', at: key }], (agent) => names[agent]);
  assert.equal(after('mongo:agentevents:insert:1'), 'that write was for b2');
  assert.equal(after('mongo:agentevents:update:1'), 'that write was for b1, the assigned agent, and it changed nothing');
  assert.equal(after('mongo:tasks:update:1'), undefined);
  assert.equal(after('before'), undefined);
  assert.equal(cutAfterEventOf(lines, () => 'b1'), undefined);
  const one = { rule: 'r', part: 'p', action: 'a', variant: 'v', reminders: 0 };
  const [row] = summarize([
    { ...one, gap: null, verdict: 'kept' },
    { ...one, gap: 'after:e', required: true, landed: true, verdict: 'broken', missing: 'm', whose: 'that write was for b2' },
  ], { repeats: 1 });
  assert.deepEqual(row.brokenGaps, ['after:e (1 of 1; that write was for b2)']);
});

test('the summary counts "kept" and "kept without a kill" apart, and shows failed polls', async () => {
  const { merge, toMarkdown } = await import('../lib/report.mjs');
  const part = { mode: 'gaps', rows: [{ rule: 'a', verdict: 'kept', killsLanded: 5, killsSaved: 2, killsAtRisk: 1 }, { rule: 'b', verdict: 'kept (no kill in this case)' }], polls: { sent: 10, failed: { 503: 1 } } };
  const table = toMarkdown(merge([part, part], 2));
  assert.match(table, /The server held none of the owed wakes\./);
  assert.match(toMarkdown(merge([{ ...part, held: { owed: 3, came: 2 } }, part], 2)), /^3 owed wakes were .* 2 of them came/m);
  assert.match(table, /^2 kept, 0 broken, 0 not tested, 2 kept without a kill/m);
  assert.match(table, /\| \*\*kept\*\* \|  \| 5 \| 2 \| 1 \|/);
  assert.match(table, /20 polls while waiting; 2 with 503 failed/);
});

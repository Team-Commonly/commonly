import test from 'node:test';
import assert from 'node:assert/strict';
import { aboutMessage, aboutTask, gapsOf, judgeWake, judgeWhole, summarize } from '../lib/judge.mjs';

const received = (...events) => new Map(events.map((event, i) => [String(i), { event }]));
const wake = (payload, extra = {}) => ({ type: 'message.posted', payload, ...extra });
const about = aboutTask(['TASK-001']);

test('one wake about the task is what was owed', () => {
  assert.equal(judgeWake(received(wake({ taskId: 'TASK-001' })), about).verdict, 'kept');
  assert.equal(judgeWake(received(wake({ content: 'finished: TASK-001, go on' })), about).verdict, 'kept');
});
test('a digest, or a wake about another task, is not', () => {
  for (const event of [wake({ taskId: 'TASK-001', boardDigest: true }), wake({ taskId: 'TASK-001' }, { deliveryMode: 'digest' }), wake({ content: 'TASK-0011' })]) {
    assert.equal(judgeWake(received(event), about).part, 'told');
  }
});
test('a reminder does not rescue a lost wake, and is no duplicate', () => {
  const reminder = wake({ content: 'TASK-001 is still open', assignedTaskWake: true });
  assert.deepEqual(judgeWake(received(reminder), about), {
    wakes: 0, reminders: 1, verdict: 'broken', part: 'told', missing: 'the wake never came; a reminder came later',
  });
  assert.deepEqual(judgeWake(received(reminder, wake({ taskId: 'TASK-001' })), about), { wakes: 1, reminders: 1, verdict: 'kept' });
});
test('two different events for one message are a duplicate', () => {
  const result = judgeWake(received(wake({ messageId: 7 }), wake({ messageId: '7' })), aboutMessage(7));
  assert.equal(result.part, 'once');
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
const kill = (gap, verdict, landed = true, required = true) => ({ ...base, gap, landed, saved: gap !== 'before', verdict, required, missing: verdict === 'broken' ? 'lost' : undefined });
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
    const row = verdictOf([control, { ...kill(gap, 'kept'), saved: false }]);
    assert.deepEqual([row.verdict, row.killsLanded, row.killsSaved], ['not tested', 1, 0]);
    assert.match(row.missing, /after something was saved/);
  }
  assert.equal(verdictOf([control, { ...kill('before', 'broken'), saved: false }]).verdict, 'broken');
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

test('"once" is not claimed when no wake came and nothing was killed', async () => {
  const { toldAndOnce } = await import('../lib/judge.mjs');
  assert.equal(toldAndOnce(received(), about, { killed: false }).once.verdict, null);
  const twice = toldAndOnce(received(wake({ taskId: 'TASK-001' }), wake({ taskId: 'TASK-001' })), about, { killed: true });
  assert.deepEqual([twice.told.verdict, twice.once.verdict], ['kept', 'broken']);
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
  const part = { mode: 'gaps', rows: [{ rule: 'a', verdict: 'kept', killsLanded: 5, killsSaved: 2 }, { rule: 'b', verdict: 'kept (no kill in this case)' }], polls: { sent: 10, failed: { 503: 1 } } };
  const table = toMarkdown(merge([part, part], 2));
  assert.match(table, /^2 kept, 0 broken, 0 not tested, 2 kept without a kill/m);
  assert.match(table, /\| \*\*kept\*\* \|  \| 5 \| 2 \|/);
  assert.match(table, /20 polls while waiting; 2 with 503 failed/);
});

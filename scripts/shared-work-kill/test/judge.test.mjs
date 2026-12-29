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
const kill = (gap, verdict, landed = true, required = true) => ({ ...base, gap, landed, verdict, required, missing: verdict === 'broken' ? 'lost' : undefined });
const verdictOf = (results, repeats = 1) => summarize(results, { repeats })[0];

test('kept needs every gap reached', () => {
  assert.equal(verdictOf([control, kill('before', 'kept'), kill('after:a', 'kept')]).verdict, 'kept');
  assert.equal(verdictOf([control, kill('before', 'kept'), kill('after:a', null, false)]).verdict, 'not tested');
  assert.equal(verdictOf([control, kill('before', 'kept')], 3).verdict, 'not tested');
  assert.equal(verdictOf([control]).verdict, 'not tested');
  assert.equal(verdictOf([kill('before', 'kept')]).verdict, 'not tested');
});
test('an optional write that was not reached is named, not judged', () => {
  const row = verdictOf([control, kill('before', 'kept'), kill('after:b', null, false, false)]);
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

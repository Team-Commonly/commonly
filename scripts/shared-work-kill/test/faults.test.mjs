import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { actions } from '../lib/actions.mjs';
import { pace } from '../lib/api.mjs';
import { killsOf, summarize } from '../lib/judge.mjs';
import { Runner } from '../lib/runner.mjs';
import { standIn } from './stand-in.mjs';
import { faults, judgeFault, judgeNoKill, judgeTooEarly } from '../lib/faults.mjs';
import { allModes, merge, toMarkdown } from '../lib/report.mjs';

const { createFault } = createRequire(import.meta.url)('../preload/faults.cjs');
class Id { constructor(v = 'new') { this.v = v; } toString() { return this.v; } }
const send = async (fault, cmd) => { let sent; await fault.mongoWrite(cmd, async (changed = cmd) => { sent = changed; }); return sent; };
const event = (payload, extra = {}) => ({ insert: 'agentevents', documents: [{ _id: new Id('1'), agentName: 'b', payload, ...extra }] });
const make = (name) => { const hits = []; return { hits, ...createFault(name, (l) => hits.push(l)) }; };

test('every listed fault can be made, and an unknown one is refused', () => {
  for (const { name } of faults.filter((f) => !f.loadOff && !f.tooEarly)) assert.ok(createFault(name));
  assert.throws(() => createFault('constructor'), /no such fault/);
});
test('a lost wake goes to nobody, and other events pass', async () => {
  const task = make('task wake lost');
  assert.equal((await send(task, event({ boardWake: true }))).documents[0].agentName, 'kill-test-nobody');
  assert.equal((await send(task, event({ messageId: '1' }))).documents[0].agentName, 'b');
  assert.equal(task.hits.length, 1);
  const message = make('message wake lost');
  assert.equal((await send(message, event({ messageId: '1' }))).documents[0].agentName, 'kill-test-nobody');
  assert.equal((await send(message, event({ boardWake: true }))).documents[0].agentName, 'b');
});
test('a doubled wake has two ids', async () => {
  const { documents } = await send(make('wake saved twice'), event({ boardWake: true }));
  assert.deepEqual(documents.map((d) => String(d._id)), ['1', 'new']);
  // The database takes only one event with the same owed key.
  const keyed = await send(make('wake saved twice'), event({ boardWake: true }, { owedKeys: ['k'] }));
  assert.deepEqual(keyed.documents.map((d) => d.owedKeys), [['k'], undefined]);
});
test('a claim is saved without the line it owes, and other task changes pass', async () => {
  const claim = (owed) => ({ findAndModify: 'tasks', query: { _id: 1 }, update: { $set: { status: 'claimed' }, $push: { updates: { text: 't' }, owedWakes: owed } } });
  const owed = { id: 'k', tries: 0, claimLine: true };
  const expected = { $set: { status: 'claimed' }, $push: { updates: { text: 't' }, owedWakes: { id: 'k', tries: 0 } } };
  // Mongoose hands the driver a document, whose fields aren't its own keys.
  class Doc { get claimLine() { return owed.claimLine; } toBSON() { return { ...owed }; } }
  for (const one of [owed, new Doc()]) {
    const fault = make('claim line not owed');
    const { query, update } = await send(fault, claim(one));
    assert.deepEqual([query, update, fault.hits.length], [{ _id: 1 }, expected, 1]);
  }
  const other = make('claim line not owed');
  for (const cmd of [claim({ id: 'k' }), { insert: 'tasks', documents: [{ owedWakes: [owed] }] }, { update: 'tasks', updates: [{ q: {}, u: { $pull: { owedWakes: { id: 'k' } } } }] }]) assert.equal(await send(other, cmd), cmd);
  assert.equal(other.hits.length, 0);
});
test('updates: the result, the clean-up and closing', async () => {
  for (const field of ['result', 'notes']) {
    const done = { findAndModify: 'tasks', query: {}, update: { $set: { status: 'done', [field]: 'x' } } };
    assert.deepEqual((await send(make('result lost'), done)).update, { $set: { status: 'done' } });
  }
  const back = { update: 'agentevents', updates: [{ q: { status: 'delivered', deliveredAt: {} }, u: { $set: { status: 'pending' } }, multi: true }] };
  const kept = (await send(make('silent delivery kept'), back)).updates[0];
  assert.deepEqual([kept.q._id, kept.multi], [{ $in: [] }, true]);
  const close = { findAndModify: 'agentevents', query: { _id: 1, status: { $in: ['pending'] }, deliveryNonce: 'n' }, update: { $set: { status: 'acked' } } };
  assert.deepEqual((await send(make('old delivery accepted'), close)).query, { _id: 1, status: { $in: ['pending'] } });
  assert.deepEqual((await send(make('close not saved'), close)).query._id, { $in: [] });
  assert.equal(await send(make('close not saved'), back), back);
});
test('a held wake stays held, and everything else about it goes on', async () => {
  const kept = make('held wake kept');
  const sendOn = { findAndModify: 'agentevents', query: { _id: 1, status: 'held', takenAt: 't' }, update: { $set: { status: 'pending' }, $unset: { takenAt: 1 } } };
  assert.deepEqual(await send(kept, sendOn), { ...sendOn, query: { ...sendOn.query, _id: { $in: [] } } });
  const take = { update: 'agentevents', updates: [{ q: { _id: 1, status: 'held' }, u: { $set: { takenAt: 't' } } }] };
  const comesBack = { update: 'agentevents', updates: [{ q: { status: 'delivered' }, u: { $set: { status: 'pending' } } }] };
  for (const cmd of [take, comesBack]) assert.equal(await send(kept, cmd), cmd);
  assert.equal(kept.hits.length, 1);
});
test('the creator can be told from outside: an agent by a wake, a person by a waiting item', async () => {
  const told = make('creator told');
  await send(told, { insert: 'tasks', documents: [{ podId: new Id('p'), createdByUserId: 'a' }] });
  const wake = (await send(told, event({ boardDigest: true, taskId: 'T' }, { deliveryMode: 'digest' }))).documents[0];
  assert.deepEqual([wake.deliveryMode, wake.payload.boardDigest], ['wake', false]);
  const item = { update: 'attentionitems', updates: [{ q: { recipientUserId: new Id('b') }, u: { $setOnInsert: { recipientUserId: new Id('b'), podId: new Id('p') } } }] };
  const { q, u } = (await send(told, item)).updates[0];
  assert.deepEqual([String(q.recipientUserId), String(u.$setOnInsert.recipientUserId)], ['a', 'a']);
});
test('only the line in the chat is swallowed', () => {
  const lost = make('chat line lost');
  assert.equal(lost.pgWrite({ table: 'messages', kind: 'insert' }, "VALUES ($1, 'system')"), true);
  assert.equal(lost.pgWrite({ table: 'messages', kind: 'insert' }, 'VALUES ($1, $2)'), false);
});

const row = (rule, verdict, action = 'x') => ({ rule, verdict, action, variant: 'v', part: 'p' });
test('a fault counts as caught only by its own rule, everywhere, and when it took effect', () => {
  const fault = { what: 'f', where: 'w', rule: 'mine' };
  const before = [row('mine', 'kept'), row('mine', 'kept', 'y'), row('other', 'kept'), row('old', 'broken')];
  const after = (...verdicts) => before.map((r, i) => ({ ...r, verdict: verdicts[i] }));
  assert.equal(judgeFault(fault, before, after('broken', 'broken', 'kept', 'broken'), 3).caught, true);
  assert.equal(judgeFault(fault, before, after('broken', 'kept', 'kept', 'broken'), 3).caught, false);
  assert.equal(judgeFault(fault, before, after('broken', 'broken', 'broken', 'broken'), 3).caught, false);
  assert.equal(judgeFault(fault, before, after('broken', 'broken', 'kept', 'broken'), 0).caught, false);
  assert.equal(judgeFault({ ...fault, rule: 'none' }, before, before, 3).caught, false);
  assert.equal(judgeFault({ ...fault, rule: 'old', mends: true }, before, after('kept', 'kept', 'kept', 'kept'), 1).caught, true);
});
test('kills that never fire may prove nothing', () => {
  assert.equal(judgeNoKill({}, [{ rule: 'r', verdict: 'not tested', killsLanded: 0 }], 4).caught, true);
  assert.equal(judgeNoKill({}, [{ rule: 'r', verdict: 'kept', killsLanded: 0 }], 4).caught, false);
  assert.equal(judgeNoKill({}, [{ rule: 'r', verdict: 'not tested' }], 0).caught, false);
});
test('kills that all come too early may prove nothing', async () => {
  const row = (verdict, killsLanded = 1) => ({ rule: 'r', verdict, killsLanded });
  assert.equal(judgeTooEarly({}, [row('not tested')]).caught, true);
  assert.equal(judgeTooEarly({}, [row('not tested'), row('kept')]).caught, false);
  assert.equal(judgeTooEarly({}, [row('not tested', 0)]).caught, false);
  // As the fault runs it: a real case, killed only before its first write.
  const fault = faults.find((f) => f.tooEarly);
  pace.factor = 0.02;
  const stack = await standIn({ killable: true });
  try {
    const cases = actions.filter(fault.cases);
    const verdict = judgeTooEarly(fault, summarize(await new Runner({ stack, waitMs: 1000, say() {} }).gaps(cases, { repeats: 1, onlyAt: 'before' }), { repeats: 1 }));
    assert.ok(verdict.caught, verdict.problems.join('; '));
  } finally { stack.stop(); }
});
test('a line that isn\'t owed shows only after a kill, and that is how its fault is caught', async () => {
  const fault = faults.find((f) => f.afterOwn);
  pace.factor = 0.02;
  const run = async (breaks, how) => {
    const stack = await standIn({ breaks, killable: true, landEvery: 1 });
    try {
      const runner = new Runner({ stack, waitMs: 1000, say() {} });
      const cases = actions.filter(fault.cases);
      return how === 'plain' ? await runner.plain(cases) : summarize(await runner.gaps(cases, { repeats: 1, onlyAt: 'own' }), { repeats: 1 });
    } finally { stack.stop(); }
  };
  assert.equal(judgeFault(fault, await run([]), await run(['repair']), 1).caught, true);
  assert.equal(judgeFault(fault, await run([], 'plain'), await run(['repair'], 'plain'), 1).caught, false);
  // A server that never owed the line has nothing to lose, and the fault says so.
  assert.match(judgeFault(fault, await run(['repair']), await run(['repair']), 1).problems.join(), /nothing to compare/);
});
test('a missed fault is listed, and random parts add up', () => {
  const missed = { mode: 'faults', shard: '1/1', faulty: 'missed', rows: [], faults: [{ what: 'f', caught: false, problems: ['p'] }] };
  assert.match(toMarkdown(merge([missed], 1)), /\| f \|.*\*\*NO\*\*/);
  const part = (seed, verdict, kills, broken) => ({ mode: 'random', rows: [{ ...row('r', verdict), killsLanded: kills, reminders: 0, brokenGaps: broken }], random: { seed, sent: 5 } });
  const all = merge([part(1, 'nothing lost', 3), part(2, 'broken', 4, ['random (1 of 4)'])], 2);
  assert.deepEqual([all.rows.length, all.rows[0].verdict, all.rows[0].killsLanded, all.random.sent], [1, 'broken', 7, 10]);
  const joined = (...rows) => merge(rows.map((r, i) => ({ mode: 'random', rows: [{ ...row('r'), reminders: 0, ...r }], random: { seed: i, sent: 1 } })), rows.length);
  const good = joined({ verdict: 'not tested', killsAtRisk: 0 }, { verdict: 'nothing lost', killsAtRisk: 2 }, { verdict: 'nothing lost', killsAtRisk: 1 });
  assert.deepEqual([good.rows[0].verdict, good.rows[0].killsAtRisk], ['nothing lost', 3]);
  assert.match(toMarkdown(good), /^1 with nothing lost, 0 broken, 0 not tested\./m);
  assert.doesNotMatch(toMarkdown(good), /kept/);
  // Cases that were left out are named, whichever part they were in.
  assert.match(toMarkdown(merge([{ mode: 'outage', rows: [], skipped: ['x: why'] }, { mode: 'outage', rows: [], skipped: ['y: why'] }], 2)), /No kill in: x: why; y: why\./);
  // What one part can't tell, the others can't make up for.
  assert.equal(joined({ verdict: 'nothing lost', killsAtRisk: 2 }, { verdict: 'not tested', doubt: true, missing: 'm' }).rows[0].verdict, 'not tested');
});

test('a kill counts once however many rules it broke, not for what is always broken, and not before anything was saved', () => {
  const r = (run, rule, verdict, extra = {}) => ({ run, action: 'a', variant: 'v', part: 'p', rule, gap: 'random', landed: true, saved: true, verdict, ...extra });
  const results = [
    r(1, 'x', 'kept', { gap: null, landed: false }), r(1, 'always', 'broken', { gap: null, landed: false }),
    r(2, 'x', 'broken'), r(2, 'y', 'broken'), r(2, 'always', 'broken'),
    r(3, 'x', 'kept'), r(3, 'always', 'broken'),
    r(4, 'x', null, { landed: false }),
    r(5, 'x', 'broken', { action: 'b' }),
    // Killed before anything was saved: nothing is owed, so it says nothing about losses.
    r(6, 'x', 'kept', { saved: false }), r(7, 'x', 'kept', { saved: false, action: 'c' }),
  ];
  // Nor is what a run without a kill couldn't tell: no wake came there, and after the kill the same news came twice.
  const once = { ...results[0], action: 'e', rule: 'told once' };
  assert.equal(killsOf([{ ...once, gap: null, verdict: null }, { ...once, gap: 'x', landed: true, saved: true, verdict: 'broken' }]).e.lost, 0);
  assert.equal(killsOf([{ ...results[0], action: 'd', gap: null, verdict: null, doubt: true }, { ...results[0], action: 'd', gap: 'x', landed: true, saved: true, verdict: 'broken' }]).d.lost, 0);
  assert.deepEqual(killsOf(results), { a: { landed: 3, saved: 2, lost: 1 }, b: { landed: 1, saved: 1, lost: 1 }, c: { landed: 1, saved: 0, lost: 0 } });
  for (const part of [{ mode: 'random', random: { seed: 1, sent: 4 } }, { mode: 'gaps' }]) {
    const table = toMarkdown(merge([part, part].map((p) => ({ ...p, shard: '1/2', rows: [], results })), 2));
    assert.match(table, /broken without a kill too, or that couldn't be told without one, are left out\./);
    assert.match(table, /\*\*10 kills landed\. 6 of them came after something was saved, and 4 \(67%\) of those lost something/);
    assert.match(table, /\| a \| 6 \| 4 \| 2 \(50%\) \|/);
    assert.match(table, /\| c \| 2 \| 0 \| 0 \|/);
  }
});
test('a mode that sent no report is said to have no result', () => {
  const table = allModes([{ mode: 'gaps', shard: '1/1', rows: [] }], 1, ['gaps', 'random']);
  assert.match(table, /Kill test: random\n\n\*\*This mode has no result/);
  assert.doesNotMatch(table.split('Kill test: random')[0], /no result/);
});

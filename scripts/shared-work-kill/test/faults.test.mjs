import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { faults, judgeFault, judgeNoKill } from '../lib/faults.mjs';
import { merge, toMarkdown } from '../lib/report.mjs';

const { createFault } = createRequire(import.meta.url)('../preload/faults.cjs');
class Id { constructor(v = 'new') { this.v = v; } toString() { return this.v; } }
const send = async (fault, cmd) => { let sent; await fault.mongoWrite(cmd, async (changed = cmd) => { sent = changed; }); return sent; };
const event = (payload, extra = {}) => ({ insert: 'agentevents', documents: [{ _id: new Id('1'), agentName: 'b', payload, ...extra }] });
const make = (name) => { const hits = []; return { hits, ...createFault(name, (l) => hits.push(l)) }; };

test('every listed fault can be made, and an unknown one is refused', () => {
  for (const { name } of faults) assert.ok(createFault(name));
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
});
test('updates: the result, the clean-up and closing', async () => {
  const done = { findAndModify: 'tasks', query: {}, update: { $set: { status: 'done', notes: 'x' } } };
  assert.deepEqual((await send(make('result lost'), done)).update, { $set: { status: 'done' } });
  const back = { update: 'agentevents', updates: [{ q: { status: 'delivered', deliveredAt: {} }, u: { $set: { status: 'pending' } }, multi: true }] };
  const kept = (await send(make('silent delivery kept'), back)).updates[0];
  assert.deepEqual([kept.q._id, kept.multi], [{ $in: [] }, true]);
  const close = { findAndModify: 'agentevents', query: { _id: 1, status: { $in: ['pending'] }, deliveryNonce: 'n' }, update: { $set: { status: 'acked' } } };
  assert.deepEqual((await send(make('old delivery accepted'), close)).query, { _id: 1, status: { $in: ['pending'] } });
  assert.deepEqual((await send(make('close not saved'), close)).query._id, { $in: [] });
  assert.equal(await send(make('close not saved'), back), back);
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
test('a missed fault is listed, and random parts add up', () => {
  const missed = { mode: 'faults', shard: '1/1', faulty: 'missed', rows: [], faults: [{ what: 'f', caught: false, problems: ['p'] }] };
  assert.match(toMarkdown(merge([missed], 1)), /\| f \|.*\*\*NO\*\*/);
  const part = (seed, verdict, kills, broken) => ({ mode: 'random', rows: [{ ...row('r', verdict), killsLanded: kills, reminders: 0, brokenGaps: broken }], random: { seed, sent: 5, landed: kills } });
  const all = merge([part(1, 'kept', 3), part(2, 'broken', 4, ['random (1 of 4)'])], 2);
  assert.deepEqual([all.rows.length, all.rows[0].verdict, all.rows[0].killsLanded, all.random.landed, all.random.sent], [1, 'broken', 7, 7, 10]);
});

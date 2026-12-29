// Every case, run to its verdict against the stand-in, without kills.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pace } from '../lib/api.mjs';
import { actions } from '../lib/actions.mjs';
import { summarize } from '../lib/judge.mjs';
import { HOURS } from '../lib/ageing.mjs';
import { Runner } from '../lib/runner.mjs';
import { standIn } from './stand-in.mjs';

pace.factor = 0.02;
async function brokenRules(breaks, cases = actions, how = {}) {
  const stack = await standIn({ breaks, ...how });
  try {
    const found = await new Runner({ stack, waitMs: 3000, say() {} }).gaps(cases, { repeats: 1 });
    return { found, rows: summarize(found, { repeats: 1 }), broken: [...new Set(found.filter((f) => f.verdict === 'broken').map((f) => f.rule))].sort() };
  } finally { stack.stop(); }
}

test('a server that keeps every rule passes every case, and each case judges something', async () => {
  const { found, broken } = await brokenRules([]);
  assert.deepEqual(broken, [], JSON.stringify(found.filter((f) => f.verdict === 'broken')));
  assert.deepEqual([...new Set(found.map((f) => f.action))].sort(), actions.map((a) => a.name).sort());
  assert.ok(found.every((f) => f.verdict === 'kept'));
});

for (const [breaks, rule, cases] of [
  ['task wake', ['saved change and its wake', 'the creator is told']],
  // The delivery cases start from such a wake, so they can't run without it.
  ['message wake', ['saved message and its wake'], actions.filter((a) => !a.keepsEvents).map((a) => ({ ...a, variants: ['new agents'] }))],
  ['chat line', ['saved change and its line in the chat']],
  ['result', ['saved whole']],
  ['creator told', ['the creator is told']],
  ['comes back', ['an unanswered delivery comes back']],
  ['latest only', ['only the latest delivery counts']],
]) {
  test(`a server that breaks "${breaks}" is caught, and only there`, async () => {
    assert.deepEqual((await brokenRules([breaks], cases)).broken, rule);
  });
}

test('an event that was handed over once and never again has not come back', async () => {
  const { found } = await brokenRules(['comes back'], actions.filter((a) => a.name === 'an agent asks for its events'));
  const back = found.filter((f) => f.rule === 'an unanswered delivery comes back');
  assert.deepEqual(back.map((f) => f.verdict), ['broken', 'broken']);
});

const only = (text) => actions.filter((a) => a.name.includes(text));

// `how`: with every asked kill landing.
const killed = { killable: true, landEvery: 1 };
const quiet = async (how, cases) => {
  const { found, rows } = await brokenRules([], cases, how);
  assert.deepEqual(found.filter((f) => f.verdict === 'broken').map((f) => [f.action, f.rule, f.missing]), []);
  return { found, rows };
};

test('a delivery that waits and is never handed over again is neither closed nor back', async () => {
  const { found } = await brokenRules(['handed over again'], only('closes a delivery'), killed);
  const at = (gap) => found.filter((f) => f.gap === gap).map((f) => f.verdict);
  assert.deepEqual([at('before'), at('after:mongo:agentevents:update:1')], [['broken'], ['kept']]);
  // Something was written, and the log doesn't show whether it was the close.
  assert.deepEqual(at('after:mongo:users:update:1'), [null]);
});

for (const status of [200, 404, 409, 410]) {
  test(`a repeated close may be answered with ${status}`, async () => {
    const { rows } = await quiet({ ...killed, closesAgain: status }, only('closes a delivery'));
    assert.deepEqual(rows.map((r) => [r.verdict, r.killsAtRisk]), [['kept', 1]]);
  });
}
test('an old close that is answered with yes but closes nothing is not judged', async () => {
  const { found } = await quiet({ does: ['ignores old'] }, only('goes silent'));
  assert.equal(found.find((f) => f.part === 'the old delivery').verdict, null);
});

test('several changes may come as one wake, and a task may be named by its title', async () => {
  const { found } = await quiet({ does: ['combines'] }, actions.filter((a) => !a.keepsEvents));
  assert.ok(found.filter((f) => /its wake|creator is told/.test(f.rule)).every((f) => f.verdict === 'kept'));
});

test('a later wake that also lists the task is not called a second telling', async () => {
  const { rows } = await quiet({ does: ['lists later'] }, only('create a task'));
  const once = rows.filter((r) => r.rule === 'told once');
  assert.ok(once.length && once.every((r) => r.verdict === 'not tested' && /can't tell/.test(r.missing)), JSON.stringify(once));
  assert.ok(rows.filter((r) => /its wake/.test(r.rule)).every((r) => r.verdict !== 'not tested' || !/wakes/.test(r.missing)));
});

test('the same news under another event id is told twice', async () => {
  const { rows } = await brokenRules(['told once'], only('release a task'));
  const once = rows.filter((r) => r.rule === 'told once' && r.part !== 'the person who created it');
  assert.ok(once.length && once.every((r) => /^broken/.test(r.verdict) && r.missing === 'the same news came under another event id'), JSON.stringify(once));
});

test('history and chat lines may use any words, and there may be more than one line', async () => {
  const { found } = await quiet({ does: ['other words'] }, actions.filter((a) => !a.keepsEvents));
  assert.ok(found.some((f) => f.rule === 'saved change and its line in the chat'));
});

test('a repair after the wait is reported with how long the test waited', async () => {
  const { rows } = await brokenRules(['task wake', 'chat line'], [...only('create a task'), ...only('claim a task')]);
  const broken = rows.filter((r) => /^broken/.test(r.verdict));
  assert.ok(broken.length >= 2 && broken.every((r) => /\(not within 3 s\)$/.test(r.missing)), JSON.stringify(broken));
});

test('a wake that is saved later, outside the request, is at risk until its own insert', async () => {
  const cases = only('create a task').map((a) => ({ ...a, variants: undefined }));
  const { rows, found } = await quiet(killed, cases);
  const wake = rows.find((r) => r.rule === 'saved change and its wake');
  assert.deepEqual([wake.verdict, wake.killsLanded, wake.killsSaved, wake.killsAtRisk], ['kept', 4, 2, 1]);
  assert.deepEqual(found.filter((f) => f.atRisk).map((f) => f.at), ['after:mongo:tasks:insert:1', 'after:mongo:tasks:insert:1']);
  // Its change is saved in one write, so no kill can split it.
  assert.equal(rows.find((r) => r.rule === 'saved whole').verdict, 'not tested');
});

test('without a repair the wake is lost, and "told once" isn\'t claimed', async () => {
  const { rows } = await brokenRules(['repair'], only('create a task'), killed);
  for (const r of rows.filter((x) => x.rule === 'saved change and its wake')) assert.deepEqual([r.verdict, r.killsAtRisk], ['broken', 1]);
  for (const r of rows.filter((x) => x.rule === 'told once')) assert.deepEqual([r.verdict, r.missing], ['not tested', 'no wake came, so "once" was not seen']);
});

test('the setup fails when its own wake never comes, or can\'t be closed', async () => {
  await assert.rejects(brokenRules(['setup wake'], only('claim a task')), /setup: .* got 0 of the 1 wakes/);
  await assert.rejects(brokenRules(['closing'], only('claim a task')), /setup: POST .*ack answered 500/);
});

test('"never came" is not called broken when the agent\'s polls failed', async () => {
  const stack = await standIn({ breaks: ['task wake'] });
  try {
    const runner = new Runner({ stack, waitMs: 300, say() {} });
    const cases = only('create a task').map((a) => ({ ...a, variants: undefined, request: (w, c) => { stack.failPolls = true; return a.request(w, c); } }));
    // The second run needs working polls for its setup.
    const ready = runner.ready.bind(runner);
    runner.ready = async (run) => { stack.failPolls = false; await ready(run); };
    const found = await runner.batch([{ action: cases[0], variant: 'new agents', gap: null, server: stack.web }]);
    assert.deepEqual(found.map((f) => [f.rule, f.verdict]), [['saved whole', 'kept'], ['saved change and its wake', null], ['told once', null]]);
    assert.ok(runner.polls.failed[503] > 0);
    assert.match(runner.unsure.join(), /polls failed/);
  } finally { stack.stop(); }
});

test('for polls and closes, saved means that their own write was confirmed', async () => {
  const stack = await standIn({ killable: true, landEvery: 1 });
  try {
    const found = await new Runner({ stack, waitMs: 1500, say() {} }).gaps([...only('asks for its events'), ...only('closes a delivery'), ...only('claim a task')], { repeats: 1 });
    for (const action of new Set(found.map((f) => f.action))) {
      const saved = [...new Set(found.filter((f) => f.action === action && f.gap && f.landed && f.saved).map((f) => f.at))];
      const landed = new Set(found.filter((f) => f.action === action && f.gap && f.landed).map((f) => f.at));
      assert.equal(landed.size, 4);
      assert.deepEqual(saved, action === 'claim a task' ? ['after:mongo:tasks:update:1', 'after:pg:messages:insert:1'] : ['after:mongo:agentevents:update:1']);
    }
  } finally { stack.stop(); }
});

test('random kills go on until enough have landed, the same for the same seed', async () => {
  const cases = actions.filter((a) => a.name.includes('names an agent'));
  const runs = [];
  for (let i = 0; i < 2; i += 1) {
    const stack = await standIn({ killable: true });
    try {
      const { results, sent, landed, saved } = await new Runner({ stack, waitMs: 400, say() {} }).random(cases, { wanted: 5, seed: 7 });
      assert.ok(saved >= 5);
      assert.ok(sent > landed);
      const kills = results.filter((r) => r.gap);
      assert.ok(kills.every((r) => r.gap === 'random' && /^done:[12]\+[0-5]$/.test(r.at)));
      runs.push(kills.map((r) => `${r.action} ${r.at}`));
    } finally { stack.stop(); }
  }
  assert.deepEqual(runs[0], runs[1]);
});

/** The case with the 25 hours, and what the servers were doing when the time passed. */
async function outage(breaks, cases) {
  const stack = await standIn({ breaks, ...killed });
  const up = [];
  const off = async () => { up.push(...stack.servers.filter((s) => s.alive).map((s) => s.name)); stack.pass(HOURS); };
  try {
    const found = await new Runner({ stack, waitMs: 3000, say: () => {} }).outage(cases, { repeats: 1, off });
    assert.ok(stack.servers.every((s) => s.alive));
    assert.deepEqual(up, [], 'a server was up while the time passed');
    return summarize(found, { repeats: 1 });
  } finally { stack.stop(); }
}

test('a wake that is owed while the server is off for 25 hours must still come', async () => {
  const rows = await outage([], actions);
  const wakes = rows.filter((r) => r.rule !== 'told once');
  assert.ok(new Set(wakes.map((r) => r.action)).size >= 7, JSON.stringify(wakes.map((r) => r.action)));
  assert.deepEqual(rows.filter((r) => r.verdict !== 'kept' || r.killsAtRisk !== 1), []);
  assert.ok(!rows.some((r) => ['saved whole', 'closed, or it comes back'].includes(r.rule)));
});

test('a server that gives up on what it owes after 24 hours is caught by this case, and by no other', async () => {
  const cases = [...only('release a task'), ...only('a person\'s message')];
  const { rows } = await brokenRules(['gives up'], cases, killed);
  assert.ok(rows.some((r) => r.verdict === 'kept'));
  assert.deepEqual(rows.filter((r) => /^broken/.test(r.verdict)), []);
  const off = (await outage(['gives up'], cases)).filter((r) => r.rule !== 'told once');
  assert.ok(off.length >= 3 && off.every((r) => r.verdict === 'broken' && r.killsAtRisk === 1), JSON.stringify(off));
  assert.match(off[0].brokenGaps[0], /^after:.*, then off for 25 hours \(1 of 1\)$/);
});

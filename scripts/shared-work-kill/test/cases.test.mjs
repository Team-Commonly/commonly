// Every case, run to its verdict against the stand-in, without kills.
import test from 'node:test';
import assert from 'node:assert/strict';
import { call, pace } from '../lib/api.mjs';
import { actions, CLAIM_LINE } from '../lib/actions.mjs';
import { killsOf, summarize, toldAndOnce } from '../lib/judge.mjs';
import { HOURS } from '../lib/ageing.mjs';
import { Runner } from '../lib/runner.mjs';
import { standIn } from './stand-in.mjs';

pace.factor = 0.02;
async function brokenRules(breaks, cases = actions, { waitMs = 3000, heldMs, repeats = 1, ...how } = {}) {
  const stack = await standIn({ breaks, ...how });
  try {
    const runner = new Runner({ stack, waitMs, heldMs, say() {} });
    const found = await runner.gaps(cases, { repeats });
    return { found, held: runner.held, rows: summarize(found, { repeats }), broken: [...new Set(found.filter((f) => f.verdict === 'broken').map((f) => f.rule))].sort() };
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
  ['line once', ['told once']],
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
  const { found, rows, held } = await brokenRules([], cases, how);
  assert.deepEqual(found.filter((f) => f.verdict === 'broken').map((f) => [f.action, f.rule, f.missing]), []);
  return { found, rows, held };
};

test('a delivery that waits and is never handed over again is neither closed nor back', async () => {
  const { found } = await brokenRules(['handed over again'], only('closes a delivery'), killed);
  const at = (gap) => found.filter((f) => f.gap === gap).map((f) => f.verdict);
  assert.deepEqual([at('before'), at('after:mongo:agentevents:update:1')], [['broken'], ['kept']]);
  // Something was written, and the log doesn't show whether it was the close.
  assert.deepEqual(at('after:mongo:users:update:1'), [null]);
});

test('a close that a kill may have lost is not called kept', async () => {
  const { found, rows } = await brokenRules(['close in two'], only('closes a delivery'), killed);
  assert.ok(found.some((f) => f.landed && f.atRisk && f.verdict === 'kept'));
  assert.deepEqual(rows.map((r) => [r.verdict, r.missing]), [['not tested', 'can\'t tell whether it was closed']]);
  assert.ok(found.filter((f) => f.landed && f.verdict === null).every((f) => f.doubt));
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
  const { found, rows } = await quiet({ does: ['other words'] }, actions.filter((a) => !a.keepsEvents));
  assert.ok(found.some((f) => f.rule === 'saved change and its line in the chat'));
  const once = rows.find((r) => r.part === CLAIM_LINE);
  assert.deepEqual([once.verdict, once.doubt], ['not tested', true]);
});

test('a claim is killed between its wakes and its line, ten times after each wake', async () => {
  const { rows, found } = await quiet({ ...killed, does: ['tells of claims'], repeats: 2 }, only('claim a task'));
  const at = (gap) => found.filter((f) => f.at === gap && f.rule === 'saved change and its line in the chat').map((f) => f.atRisk);
  // As the server saves them, the line comes first, so these kills put nothing at risk.
  for (const n of [1, 2]) assert.deepEqual(at(`after:mongo:agentevents:insert:${n}`), [false, false]);
  for (const n of [1, 2]) assert.deepEqual(at(`after:mongo:agentevents:insert:${n} before:pg:messages:insert:1`), Array(10).fill(true));
  for (const r of rows.filter((x) => /line/.test(x.rule + x.part))) assert.deepEqual([r.verdict, r.killsAtRisk], ['kept', 22]);
});

test('a line that is lost only there is caught there', async () => {
  const { rows } = await brokenRules(['repair'], only('claim a task'), { ...killed, does: ['tells of claims'], repeats: 2 });
  const line = rows.find((r) => r.rule === 'saved change and its line in the chat');
  assert.deepEqual([line.verdict, line.brokenGaps.filter((gap) => gap.includes(' before:')).map((gap) => /\((.*)\)$/.exec(gap)[1])], ['broken', ['10 of 10', '10 of 10']]);
});

test('a wake that the server holds is owed all the same: it may come after a longer wait', async () => {
  const how = { ...killed, does: ['holds'], waitMs: 400, heldMs: 5000 };
  const { rows, held, found } = await quiet(how, only('an agent\'s message names'));
  assert.deepEqual(rows.map((r) => [r.rule, r.verdict]), [['saved message and its wake', 'kept'], ['told once', 'kept']]);
  assert.ok(held.owed >= 3 && held.came === held.owed, JSON.stringify(held));
  assert.ok(found.some((f) => f.held));
});

test('a kill that comes after the held-back line has not landed between the two', async () => {
  const { rows, found } = await brokenRules([], only('claim a task'), { ...killed, does: ['tells of claims', 'line first'], waitMs: 400 });
  const between = found.filter((f) => f.at?.includes(' before:'));
  assert.ok(between.length && between.every((f) => f.landed === false && f.verdict === null), JSON.stringify(between));
  const line = rows.find((r) => r.rule === 'saved change and its line in the chat');
  assert.equal(line.verdict, 'not tested');
  assert.match(line.missing, /^kill didn't land at: after:mongo:agentevents:insert:1 before:pg:messages:insert:1/);
});

test('waiting on for a held wake gives nothing else more time', async () => {
  const [message, claim] = [only('an agent\'s message names')[0], only('claim a task')[0]];
  let held = [];
  const came = () => held.length > 0 && held.every((item) => toldAndOnce(item.to.events, item.matches).told.verdict === 'kept');
  const isLine = (item) => item.rule === 'saved change and its line in the chat';
  const cases = [
    { ...message, after: async (...args) => { const owed = await message.after(...args); held = owed.filter((item) => item.type === 'wake'); return owed; } },
    // Its line comes only once the held wake has come, which is too late.
    { ...claim, after: async (...args) => (await claim.after(...args)).map((item) => (isLine(item) && !came() ? { ...item, verdict: 'broken', never: true, missing: 'the line never came' } : item)) },
  ];
  const stack = await standIn({ does: ['holds'], holdMs: 5000, killable: true });
  try {
    const runner = new Runner({ stack, waitMs: 400, heldMs: 20000, say() {} });
    const found = await runner.batch(cases.map((action) => ({ action, variant: 'new agents', gap: null, server: stack.web })));
    const verdicts = (action) => found.filter((f) => f.action === action.name).map((f) => [f.rule, f.verdict]);
    assert.deepEqual(verdicts(message), [['saved message and its wake', 'kept'], ['told once', 'kept']]);
    assert.ok(came());
    assert.deepEqual(found.filter(isLine).map((f) => [f.verdict, f.missing]), [['broken', 'the line never came (not within 0.4 s)']]);
    assert.deepEqual(runner.held, { owed: 1, came: 1 });
  } finally { stack.stop(); }
});

test('a wake that is held and never sent is lost', async () => {
  const { rows, held } = await brokenRules(['held wake'], only('an agent\'s message names'), { ...killed, does: ['holds'], waitMs: 400, heldMs: 2000 });
  const wake = rows.find((r) => r.rule === 'saved message and its wake');
  assert.match(wake.verdict, /^broken/);
  const [, waited] = /^the wake never came, though the log shows a held one for this agent \(not within ([\d.]+) s\)$/.exec(wake.missing) || [];
  assert.ok(Number(waited) > 0.4, wake.missing);
  assert.ok(held.owed > 0 && held.came === 0, JSON.stringify(held));
});

test('the case with one wake too many gets it held, and every wake before it closed', async () => {
  const cases = actions.filter((a) => a.holds || /^give a task|names an agent/.test(a.name));
  const { found, held } = await quiet({ ...killed, holdMs: 100 }, cases);
  assert.deepEqual([...new Set(found.filter((f) => f.held).map((f) => f.action))], actions.filter((a) => a.holds).map((a) => a.name));
  assert.ok(held.owed >= 3 && held.came === held.owed, JSON.stringify(held));
});

test('that case says nothing about a server that holds no wake', async () => {
  const cases = actions.filter((a) => a.holds);
  const { rows, held } = await quiet({ ...killed, does: ['never holds'] }, cases);
  assert.ok(rows.length === 2 && rows.every((r) => r.verdict === 'not tested' && r.missing === 'the server held no wake'), JSON.stringify(rows));
  assert.deepEqual(held, { owed: 0, came: 0 });
  assert.deepEqual((await outage([], cases, undefined, ['never holds'])).skipped, [`${cases[0].name} (new agents): the server held no wake`]);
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
async function outage(breaks, cases, say = () => {}, does = []) {
  const stack = await standIn({ breaks, does, ...killed });
  const up = [];
  const off = async () => { up.push(...stack.servers.filter((s) => s.alive).map((s) => s.name)); stack.pass(HOURS); };
  try {
    const runner = new Runner({ stack, waitMs: 3000, say });
    const found = await runner.outage(cases, { repeats: 1, off });
    assert.ok(stack.servers.every((s) => s.alive));
    assert.deepEqual(up, [], 'a server was up while the time passed');
    return Object.assign(summarize(found, { repeats: 1 }), { found, skipped: runner.skipped });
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

test('a repair in the very millisecond of the kill is logged after it, also when 25 hours pass', async () => {
  const stack = await standIn(killed);
  const { now } = Date;
  try {
    const ask = async (method, path, options) => (await call(stack.web.base, method, path, options)).json;
    await ask('POST', '/api/auth/register', { body: { email: 'e', username: 'n' } });
    const { token } = await ask('POST', '/api/auth/login', { body: { email: 'e' } });
    const { _id } = await ask('POST', '/api/pods', { token, body: {} });
    const still = now();
    Date.now = () => still;
    await ask('POST', `/api/v1/tasks/${_id}`, { token, body: { title: 't', assignee: 'b' }, killId: 'k', killAt: 'after:mongo:tasks:insert:1' });
    stack.pass(HOURS);
    await ask('GET', `/api/v1/tasks/${_id}`, { token });
    const [kill, repair] = stack.web.log().slice(-2);
    assert.deepEqual([kill.t, repair.key], ['kill', 'mongo:agentevents:insert:1']);
    assert.ok(repair.ms > kill.ms, `kill at ${kill.ms}, repair at ${repair.ms}`);
  } finally { Date.now = now; stack.stop(); }
});

test('what the 25 hours lose without a kill is not blamed on a kill', async () => {
  const cases = only('give a task').map((a) => ({ ...a, variants: undefined }));
  const wakes = (await outage(['ageing'], cases)).filter((r) => r.rule !== 'told once');
  assert.deepEqual(wakes.map((r) => r.verdict).sort(), ['broken (without a kill)', 'kept']);
  assert.match(wakes.find((r) => r.verdict !== 'kept').missing, /^after 25 hours without a kill: the wake never came/);
});

test('a server that throws its wakes away after a day is broken without a kill', async () => {
  const rows = await outage(['drops old wakes'], only('a person\'s message'));
  const wakes = rows.filter((r) => r.rule !== 'told once');
  assert.ok(wakes.length && wakes.every((r) => r.verdict === 'broken (without a kill)' && /^after 25 hours without a kill: the wake never came/.test(r.missing)), JSON.stringify(wakes));
  // Nothing is blamed on a kill, and "once" wasn't seen.
  assert.ok(Object.values(killsOf(rows.found)).every((one) => one.lost === 0));
  assert.ok(rows.filter((r) => r.rule === 'told once').every((r) => r.verdict === 'not tested'));
});

test('the outage says which cases it kills nothing in, and why', async () => {
  const said = [];
  const [create, claim, message] = [...only('create a task'), ...only('claim a task'), ...only('a person\'s message')].map((a) => ({ ...a, variants: undefined }));
  const rows = await outage(['message wake'], [{ ...create, own: 'mongo:elsewhere:insert' }, claim, message], (text) => said.push(text));
  assert.deepEqual(rows.skipped, [
    `${create.name} (new agents): its own write isn't in the log`,
    `${claim.name} (new agents): it owes no agent a wake`,
    `${message.name} (new agents): nothing it owes came without a kill`,
  ]);
  for (const one of rows.skipped) assert.ok(said.some((text) => text.includes(one)));
  assert.equal(rows.find((r) => r.action === create.name).missing, 'its own write isn\'t in the log');
});

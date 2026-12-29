// The background traffic of the random kills, against the stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pace } from '../lib/api.mjs';
import { actions } from '../lib/actions.mjs';
import { faults, judgeNoLoad } from '../lib/faults.mjs';
import { brokenByLoad, randomReport } from '../lib/judge.mjs';
import { CLIENT, Load, SIZE } from '../lib/load.mjs';
import { merge, toMarkdown } from '../lib/report.mjs';
import { Runner } from '../lib/runner.mjs';
import { standIn } from './stand-in.mjs';

pace.factor = 0.02;
const later = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const claimOnly = actions.filter((a) => a.name === 'claim a task');
const random = async (options, how = {}, cases = claimOnly) => {
  const stack = await standIn({ killable: true, ...options });
  try { return randomReport(await new Runner({ stack, waitMs: 1500, say() {} }).random(cases, { wanted: 3, seed: 1, ...how })); } finally { stack.stop(); }
};

test('the load keeps 8 going, does every kind of work, and is refused nothing', async () => {
  // Nothing is taken back here: on a slow machine a late close would be refused.
  const stack = await standIn({ comesBackMs: 60_000 });
  try {
    const load = new Load({ servers: stack.servers });
    await load.prepare(stack.web.base);
    const kinds = new Set();
    const next = load.next.bind(load);
    let most = 0;
    load.next = (space) => { const r = next(space); kinds.add(`${r.method} ${r.path.replace(/[a-f0-9]{24}|TASK-\d+/g, ':id').split('?')[0]}`); most = Math.max(most, load.sent - load.answered + 1); return r; };
    assert.equal(await load.during(async () => { await later(400); return 'done'; }), 'done');
    assert.equal(most, SIZE);
    assert.equal(kinds.size, 7, [...kinds].join(', '));
    assert.deepEqual([load.refused, load.idle], [{}, 0]);
    const { sent } = load;
    await later(50);
    assert.equal(load.sent, sent);
  } finally { stack.stop(); }
});

test('nobody goes over what they may do in a minute', () => {
  const load = new Load({ servers: [] });
  const space = { used: new Map() };
  const allowed = (name, what) => Array.from({ length: 200 }, () => load.may(space, { name }, what)).filter(Boolean).length;
  assert.deepEqual([allowed('a', 'create'), allowed('b', 'create'), allowed('a', 'claim')], [15, 15, 25]);
});

test('a server that is down gives its share to the other one, and gets it back', () => {
  const [one, two] = [{ serving: true }, { serving: true }];
  const load = new Load({ servers: [one, two] });
  const shares = () => Array.from({ length: SIZE }, (_, i) => load.serverFor(i)).filter((s) => s === one).length;
  assert.equal(shares(), 4);
  one.serving = false;
  assert.equal(shares(), 0);
  one.serving = true;
  assert.equal(shares(), 4);
});

test('a kill counts only with 3 load requests open', async () => {
  const enough = await random({ load: 3 });
  assert.equal(enough.faulty, null);
  assert.ok(enough.random.saved >= 3 && enough.random.open.every((n) => n === 3));
  const few = await random({ load: 2 });
  assert.equal(few.random.landed, 0);
  assert.ok(few.random.tooQuiet > 0);
  assert.match(few.faulty, /fewer than 3/);
  assert.ok(few.rows.every((r) => r.verdict === 'not tested'));
});

test('random goes on until enough kills came after something was saved, and says so if they never do', async () => {
  // The killed request of every second case leaves nothing behind.
  const nothingAt = (every) => {
    let n = 0;
    return claimOnly.map((a) => ({ ...a, after: async (base, w, c, run) => { if (run.gap) n += 1; return run.gap && n % every === 0 ? null : a.after(base, w, c, run); } }));
  };
  const some = await random({ landEvery: 1 }, {}, nothingAt(2));
  assert.equal(some.faulty, null);
  assert.ok(some.random.saved >= 3 && some.random.landed > some.random.saved);
  const none = await random({}, {}, nothingAt(1));
  assert.deepEqual([none.random.saved, none.random.landed > 0], [0, true]);
  assert.match(none.faulty, /only 0 of 3 kills came after something was saved/);
});

test('random spends no kill on an action whose own write comes last, and says it isn\'t tested', async () => {
  const cases = actions.filter((a) => a.keepsEvents && a.request);
  const both = await random({}, {}, [...cases, ...claimOnly]);
  assert.equal(both.faulty, null);
  const late = both.rows.filter((r) => r.action !== 'claim a task');
  assert.ok(late.length >= 2 && late.every((r) => r.verdict === 'not tested' && /own write comes last/.test(r.missing) && !r.killsLanded));
  const claims = both.rows.filter((r) => r.action === 'claim a task');
  // Its line was saved after some of those kills. The change itself is one write, which no kill can split.
  const line = claims.find((r) => r.rule === 'saved change and its line in the chat');
  assert.ok(line.verdict === 'nothing lost' && line.killsSaved >= 3 && line.killsAtRisk > 0, JSON.stringify(claims));
  assert.equal(claims.find((r) => r.rule === 'saved whole').verdict, 'not tested');
  const alone = await random({}, {}, cases);
  assert.deepEqual([alone.random.sent, /own write comes last/.test(alone.faulty)], [0, true]);
});

test('a load that is switched off is caught, and one that runs is not mistaken for it', async () => {
  const fault = faults.find((f) => f.loadOff);
  const off = await random({ load: 0 }, { loadOff: true });
  const verdict = judgeNoLoad(fault, off);
  assert.ok(verdict.caught, verdict.problems.join('; '));
  assert.equal(judgeNoLoad(fault, await random({ load: 4 })).caught, false);
});

test('what only the load breaks is the test\'s own fault', () => {
  const r = (rule, verdict, gap = null) => ({ rule, part: 'p', action: 'a', variant: 'v', gap, verdict });
  const calm = [r('x', 'kept'), r('y', 'broken'), r('z', 'kept')];
  const spoiled = brokenByLoad(calm, [r('x', 'broken'), r('y', 'broken'), r('z', 'kept'), r('z', 'broken', 'random')]);
  assert.deepEqual(spoiled, ['x / p / a / v']);
  const done = { results: [], wanted: 0, landed: 0, saved: 0, sent: 0, tooQuiet: 0, traffic: { idle: 0 } };
  assert.match(randomReport({ ...done, spoiled }).faulty, /load itself broke: x/);
  assert.equal(randomReport({ ...done, spoiled: [] }).faulty, null);
});

test('the report shows how many were open: lowest, middle, highest', () => {
  const part = (open, n) => ({ mode: 'random', rows: [], random: { seed: 1, sent: 9, open, tooQuiet: 2, slowestMs: 4000 * n, traffic: { sent: 100, refused: { 429: n } } } });
  const table = toMarkdown(merge([part([4, 3, 4], 1), part([8, 5], 2)], 2));
  assert.match(table, /lowest 3, middle 4, highest 8\. 4 more kills/);
  assert.match(table, /sent 200 requests; the server refused 3 with 429\. .*took 8 s/);
});

test('the load and the preload agree on the client name', () => {
  const { hookHttp } = createRequire(import.meta.url)('../preload/hooks.cjs');
  let counted = 0;
  class Server { emit() {} }
  hookHttp(Server, { runLoad: () => { counted += 1; } });
  new Server().emit('request', { headers: { 'user-agent': CLIENT } }, {});
  assert.equal(counted, 1);
});

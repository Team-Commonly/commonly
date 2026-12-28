import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_RESTARTS, workInTurn, workTogether } from '../lib/schedule.mjs';

const seat = (name) => ({ name, restarts: 0, limit_reached: 0 });
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

// A run in memory: `inbox` holds what is new for each seat, `turn` says what a
// seat does in one turn.
function world(turn) {
  const inbox = { a: [], b: [] };
  const log = [];
  return {
    inbox,
    log,
    hooks: {
      pollMs: 5,
      outOfTime: () => false,
      async start(who, news) {
        log.push(`${who.name} starts${news ? ` with ${news.join('+')}` : ''}`);
        await turn(who, news, inbox);
        log.push(`${who.name} stops`);
      },
      async newsFor(who) { return inbox[who.name].splice(0); },
      async handIn(who) { log.push(`${who.name} hands in`); },
    },
  };
}

test('two agents start together, and both hand in after both have stopped', async () => {
  const w = world((who) => pause(who.name === 'a' ? 5 : 20));
  await workTogether([seat('a'), seat('b')], w.hooks);
  assert.deepEqual(w.log, ['a starts', 'b starts', 'a stops', 'b stops', 'a hands in', 'b hands in']);
});

test('news wakes a stopped agent, and one restart hands over all of it', async () => {
  const w = world(async (who, news, inbox) => {
    if (who.name === 'b') {
      await pause(30);
      inbox.a.push('push', 'note');
    }
  });
  const a = seat('a');
  await workTogether([a, seat('b')], w.hooks);
  assert.ok(w.log.includes('a starts with push+note'));
  assert.equal(a.restarts, 1);
});

test('two agents that keep waking each other stop at the limit, and it is counted', async () => {
  const w = world(async (who, news, inbox) => { inbox[who.name === 'a' ? 'b' : 'a'].push('news'); });
  const seats = [seat('a'), seat('b')];
  await workTogether(seats, w.hooks);
  assert.deepEqual(seats.map((s) => s.restarts), [MAX_RESTARTS, MAX_RESTARTS]);
  assert.ok(seats.some((s) => s.limit_reached > 0));
});

test('news from an agent that finishes while the other is being looked at is not lost', async () => {
  let finishB;
  const w = world((who, news, inbox) => {
    if (who.name === 'a') return undefined;
    return new Promise((done) => { finishB = () => { inbox.a.push('last push'); done(); }; });
  });
  let looked = false;
  const newsFor = async (who) => {
    const news = w.inbox[who.name].splice(0);
    if (who.name === 'a' && !looked) { looked = true; finishB(); await pause(5); }
    return news;
  };
  await workTogether([seat('a'), seat('b')], { ...w.hooks, newsFor });
  assert.ok(w.log.includes('a starts with last push'));
});

test('when the time is up nobody restarts or hands in', async () => {
  let up = false;
  const w = world(async (who, news, inbox) => { inbox.a.push('news'); up = true; });
  await workTogether([seat('a')], { ...w.hooks, outOfTime: () => up });
  assert.deepEqual(w.log, ['a starts', 'a stops']);
});

test('in turn, the first hands in before the second starts, and news wakes nobody', async () => {
  const w = world(async (who, news, inbox) => { inbox.a.push('news'); });
  await workInTurn([seat('a'), seat('b')], w.hooks);
  assert.deepEqual(w.log, ['a starts', 'a stops', 'a hands in', 'b starts', 'b stops', 'b hands in']);
});

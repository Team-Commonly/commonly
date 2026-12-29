/**
 * Small histories, written by hand, where a rule could easily blame a server that
 * did nothing wrong, each next to one where the server is wrong.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { check, createReference } = require('../src');

const { limits } = createReference();
const M = 60000;
const CUT = { ok: false, unknown: true };
const OK = { ok: true };

/** Calls one after another. `at` is [step, minute]. */
function write(calls) {
  const history = [];
  let sequence = 0;
  const add = ([step, minute], op, who, args, answer, more) => {
    history.push({
      step, time: minute * M, server: 0, op, who, args, start: sequence += 1, answer, end: sequence += 1, ...more,
    });
  };
  calls({
    add,
    board: (at, tasks) => add(at, 'board', 'person', {}, { ok: true, tasks }),
    end: (at) => add(at, 'end', 'world', { quiet: true }, OK),
  });
  return check(history, limits);
}
const rules = (broken) => broken.map((one) => one.rule);
const row = (state, holder = null, until = 0, notesBy = null, task = 't1') => ({
  task, state, holder, until: until * M, notesBy,
});
const event = (id, delivery, more) => ({
  event: id, delivery, handoffs: [], finished: [], settled: [], tasks: [], ...more,
});
/** `maker` makes t1, and a0 claims it until minute 30. */
const claimed = ({ add, board }, maker = 'person') => {
  add([0, 0], 'createTask', maker, { after: null, to: null }, { ok: true, task: 't1', held: [] });
  board([0, 0], [row('open')]);
  add([1, 0], 'claim', 'a0', { task: 't1' }, { ok: true, until: 30 * M, claimedAt: 0 });
  board([1, 0], [row('claimed', 'a0', 30)]);
};

const finishedAgain = (who, request) => write((w) => {
  claimed(w);
  w.add([2, 1], 'complete', 'a0', { task: 't1' }, OK, { heard: false, request: 50 });
  w.add([3, 2], 'complete', who, { task: 't1' }, OK, { request });
  w.board([3, 2], [row('done', null, 0, who)]);
  w.end([4, 3]);
});
test('C4: the agent that finished a task may hear "fine" again', () => {
  assert.deepEqual(finishedAgain('a0', 50), []);
  assert.deepEqual(finishedAgain('a0', 60), []);
});
test('C4: another agent may not finish it again', () => {
  // Finished twice, and the notes of the first are gone.
  assert.deepEqual(rules(finishedAgain('a1', 60)), ['C4', 'C4']);
});

const claimAfter = (op, answer) => write((w) => {
  claimed(w);
  w.add([2, 1], op, 'a0', { task: 't1' }, answer);
  w.add([2, 1], 'claim', 'a1', { task: 't1' }, { ok: true, until: 31 * M, claimedAt: M });
  w.board([2, 1], [row('claimed', 'a1', 31)]);
  w.add([3, 2], 'complete', 'a1', { task: 't1' }, OK);
  w.board([3, 2], [row('done', null, 0, 'a1')]);
  w.end([4, 3]);
});
test('C1: a block or release that a restart cut off may have freed the task', () => {
  assert.deepEqual(claimAfter('block', CUT), []);
  assert.deepEqual(claimAfter('release', CUT), []);
  assert.deepEqual(rules(claimAfter('block', { ok: false, reason: 'busy' })), ['C1']);
  assert.deepEqual(rules(claimAfter('note', CUT)), ['C1']);
});

const lateRelease = (answer, after) => write((w) => {
  claimed(w);
  w.add([2, 31], 'claim', 'a1', { task: 't1' }, { ok: true, until: 61 * M, claimedAt: 31 * M });
  w.board([2, 31], [row('claimed', 'a1', 61)]);
  w.add([3, 32], 'release', 'a0', { task: 't1' }, answer);
  w.board([3, 32], [after]);
  w.add([4, 33], 'complete', 'a1', { task: 't1' }, OK);
  w.board([4, 33], [row('done', null, 0, 'a1')]);
  w.end([5, 34]);
});
test('C3: a late release that was cut off counts only when the board shows it', () => {
  assert.deepEqual(lateRelease(CUT, row('claimed', 'a1', 61)), []);
  assert.ok(rules(lateRelease(CUT, row('open'))).includes('C3'));
  assert.ok(rules(lateRelease(OK, row('open'))).includes('C3'));
});

test('C3: a claim that was cut off may be why a finish is allowed', () => {
  const finish = (claim) => rules(write((w) => {
    claimed(w);
    w.add([2, 31], 'claim', 'a1', { task: 't1' }, { ok: true, until: 61 * M, claimedAt: 31 * M });
    w.board([2, 31], [row('claimed', 'a1', 61)]);
    w.add([3, 32], 'release', 'a1', { task: 't1' }, OK);
    w.board([3, 32], [row('open')]);
    if (claim) w.add([4, 33], 'claim', 'a0', { task: 't1' }, CUT);
    w.add([4, 33], 'complete', 'a0', { task: 't1' }, OK);
    w.board([4, 33], [row('done', null, 0, 'a0')]);
    w.end([5, 34]);
  }));
  assert.deepEqual(finish(true), []);
  assert.deepEqual(finish(false), ['C3']);
});

test('C4: a finish that was cut off, and that the board shows, stays finished', () => {
  const reopened = (state) => rules(write((w) => {
    claimed(w);
    w.add([2, 1], 'complete', 'a0', { task: 't1' }, CUT);
    w.board([2, 1], [row('done', null, 0, 'a0')]);
    w.board([3, 2], [state]);
    w.end([4, 3]);
  }));
  assert.deepEqual(reopened(row('done', null, 0, 'a0')), []);
  assert.ok(reopened(row('open')).includes('C4'));
});

test('H4: an ack that was cut off may have closed the event', () => {
  const lateAck = (answer) => rules(write((w) => {
    w.board([0, 0], []);
    w.add([1, 0], 'poll', 'a0', {}, { ok: true, events: [event('e1', 'd1')] });
    w.add([2, 11], 'poll', 'a0', {}, { ok: true, events: [event('e1', 'd2')] });
    w.add([3, 12], 'ack', 'a0', { event: 'e1', delivery: 'd2' }, answer);
    w.add([4, 13], 'ack', 'a0', { event: 'e1', delivery: 'd1' }, OK);
    w.board([4, 13], []);
    w.end([5, 13]);
  }));
  assert.deepEqual(lateAck(CUT), []);
  assert.deepEqual(lateAck(OK), []);
  assert.deepEqual(lateAck({ ok: false, reason: 'busy' }), ['H4']);
});

test('D3: the maker may hear that a claim ran out, and not that one ended which did not', () => {
  const heard = (minute, times = 1) => rules(write((w) => {
    claimed(w, 'a1');
    for (let n = 0; n < times; n += 1) {
      w.add([2, minute], 'poll', 'a1', {}, { ok: true, events: [event(`e${n}`, `d${n}`, { settled: [{ task: 't1', state: 'open' }], tasks: ['t1'] })] });
      w.add([2, minute], 'ack', 'a1', { event: `e${n}`, delivery: `d${n}` }, OK);
    }
    w.board([2, minute], [minute < 30 ? row('claimed', 'a0', 30) : row('open')]);
    w.add([3, 42], 'claim', 'a1', { task: 't1' }, { ok: true, until: 72 * M, claimedAt: 42 * M });
    w.add([3, 42], 'complete', 'a1', { task: 't1' }, OK);
    w.board([3, 42], [row('done', null, 0, 'a1')]);
    w.end([4, 43]);
  }));
  assert.deepEqual(heard(41), []);
  assert.deepEqual(heard(20), ['D3']);
  assert.deepEqual(heard(41, 2), ['D3']);
});

// ---- E2: when a wake counts, and as whose.
/** a0 makes `count` tasks for a1 at minute 0; a1 looks at the minutes in `polls`, and finds them at the last. */
const madeTasks = (count, polls, { more = {}, before = () => {} } = {}) => rules(write((w) => {
  const ids = Array.from({ length: count }, (_, n) => `t${n}`);
  for (const task of ids) w.add([0, 0], 'createTask', 'a0', { after: null, to: 'a1' }, { ok: true, task, held: [] });
  w.board([0, 0], ids.map((task) => row('open', null, 0, null, task)));
  const last = polls.at(-1);
  polls.slice(0, -1).forEach((minute, n) => w.add([n + 1, minute], 'poll', 'a1', {}, { ok: true, events: [] }));
  before(w, polls.length);
  w.add([polls.length, last], 'poll', 'a1', {}, { ok: true, events: ids.map((task, n) => event(`e${n}`, `d${n}`, { tasks: [task], ...more })) });
  ids.forEach((task, n) => {
    w.add([polls.length, last], 'complete', 'a1', { task }, OK);
    w.add([polls.length, last], 'ack', 'a1', { event: `e${n}`, delivery: `d${n}` }, OK);
  });
  // The maker knows already.
  w.add([polls.length, last], 'poll', 'a0', {}, { ok: true, events: [event('news', 'dn', { settled: ids.map((task) => ({ task, state: 'done' })) })] });
  w.add([polls.length, last], 'ack', 'a0', { event: 'news', delivery: 'dn' }, OK);
  w.board([polls.length, last], ids.map((task) => row('done', null, 0, 'a1', task)));
  w.end([polls.length + 1, last + 1]);
})).filter((rule) => rule === 'E2').length;

test('E2: wakes that come late, all at once, are still too many', () => {
  assert.equal(madeTasks(20, [0.5, 1]), 2); // the pair, and all
  assert.equal(madeTasks(5, [0.5, 1]), 1);
  assert.equal(madeTasks(4, [0.5, 1]), 0);
});
test('E2: an inbox that nobody opened for long shows no time for its wakes', () => {
  assert.equal(madeTasks(5, [20]), 0);
  assert.equal(madeTasks(5, [18, 20]), 1);
});
test('E2: a text that says the tasks are not new is a reminder', () => {
  assert.equal(madeTasks(20, [0.5, 1], { more: { newTasks: [] } }), 0);
});
test('E2: news that rides along on a turn of a person or a timer is no wake by an agent', () => {
  assert.equal(madeTasks(5, [0.5, 1], {
    before: (w, step) => w.add([step, 1], 'schedule', 'server', { to: 'a1' }, OK),
  }), 0);
  assert.equal(madeTasks(5, [0.5, 1], {
    more: { handoffs: [{ message: 'm1', from: 'person' }] },
    before: (w, step) => w.add([step, 1], 'post', 'person', { to: 'a1', replyTo: null }, { ok: true, message: 'm1', reached: ['a1'] }),
  }), 0);
});

/** a0 writes to a1 at the minutes in `posts`, a person writes to `to` in between, and a1 reads each at once. */
const written = (posts, person) => rules(write((w) => {
  posts.forEach((minute, n) => {
    if (person && person.after === n) {
      if (person.op === 'post') w.add([n, minute], 'post', 'person', { to: 'a2', replyTo: null }, { ok: true, message: 'p', reached: ['a2'] });
      else w.add([n, minute], 'createTask', 'person', { after: null, to: null }, CUT);
    }
    w.add([n, minute], 'post', 'a0', { to: 'a1', replyTo: null }, { ok: true, message: `m${n}`, reached: ['a1'] });
    w.add([n, minute], 'poll', 'a1', {}, { ok: true, events: [event(`e${n}`, `d${n}`, { handoffs: [{ message: `m${n}`, from: 'a0' }] })] });
    w.add([n, minute], 'ack', 'a1', { event: `e${n}`, delivery: `d${n}` }, OK);
  });
  if (person?.op === 'post') {
    w.add([posts.length, 9], 'poll', 'a2', {}, { ok: true, events: [event('ep', 'dp', { handoffs: [{ message: 'p', from: 'person' }] })] });
    w.add([posts.length, 9], 'ack', 'a2', { event: 'ep', delivery: 'dp' }, OK);
  }
  w.board([posts.length, 9], []);
  w.end([posts.length + 1, 10]);
}));
test('E2: a person who writes may clear the count, for the pod', () => {
  assert.deepEqual(written([0, 1, 2, 3]), []);
  assert.deepEqual(written([0, 1, 2, 3, 4]), ['E2']);
  assert.deepEqual(written([0, 1, 2, 3, 5]), []);
  assert.deepEqual(written([0, 1, 2, 3, 4], { op: 'post', after: 3 }), []);
  assert.deepEqual(written([0, 1, 2, 3, 4], { op: 'createTask', after: 3 }), []);
  assert.deepEqual(written([0, 0.5, 1, 1.5, 2, 2.5], { op: 'post', after: 1 }), ['E2']);
});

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

/** Calls one after another. `at` is [step, minute]. `more` is what else the server states. */
function write(calls, more = {}) {
  const history = [];
  let sequence = 0;
  const add = ([step, minute], op, who, args, answer, more) => {
    history.push({
      step, time: minute * M, server: 0, op, who, args, start: sequence += 1, answer, end: sequence += 1, ...more,
    });
    return history.at(-1);
  };
  calls({
    add,
    board: (at, tasks) => add(at, 'board', 'person', {}, { ok: true, tasks }),
    end: (at) => add(at, 'end', 'world', { quiet: true }, OK),
  });
  return check(history, { ...limits, ...more });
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
test('E2: an agent is not blamed for a turn that a timer started and its news joined', () => {
  // The server wakes a1 four times for a0, and the fifth event was waiting before a0 did anything.
  const joined = (op, looked, by = 'createTask') => rules(write((w) => {
    w.add([0, 0], 'poll', 'a1', {}, { ok: true, events: [] });
    w.add([1, 0], op, 'server', op === 'schedule' ? { to: 'a1' } : {}, OK);
    if (looked) w.add([1, 0], 'poll', 'a1', {}, { ok: true, events: [] });
    const ids = Array.from({ length: 5 }, (_, n) => `t${n}`);
    ids.forEach((id, n) => {
      const at = [n + 2, 1 + n / 2];
      if (by === 'post') w.add(at, 'post', 'a0', { to: 'a1', replyTo: null }, { ok: true, message: id, reached: ['a1'] });
      else w.add(at, 'createTask', 'a0', { after: null, to: 'a1' }, { ok: true, task: id, held: [] });
      const says = by === 'post' ? { handoffs: [{ message: id, from: 'a0' }] } : { tasks: [id], newTasks: [id] };
      w.add(at, 'poll', 'a1', {}, { ok: true, events: [event(`e${n}`, `d${n}`, says)] });
      w.add(at, 'ack', 'a1', { event: `e${n}`, delivery: `d${n}` }, OK);
      w.add(at, 'poll', 'a1', {}, { ok: true, events: [] });
    });
    w.board([8, 4], []);
    w.end([9, 5]);
  }));
  for (const by of ['createTask', 'post']) {
    assert.deepEqual(joined('tick', false, by), [], by);
    assert.deepEqual(joined('schedule', false, by), [], by);
    assert.deepEqual(joined('tick', true, by), ['E2'], by);
  }
});

test('E2: an event whose first cause does not show is not pinned on one agent', () => {
  /** a3 wakes a0 five times, and `more` is what else the first event holds. */
  const five = (before, more = {}) => rules(write((w) => {
    w.add([0, 0], 'poll', 'a0', {}, { ok: true, events: [] });
    before(w);
    for (let n = 0; n < 5; n += 1) {
      const at = [n + 1, n / 2];
      w.add(at, 'post', 'a3', { to: 'a0', replyTo: null }, { ok: true, message: `m${n}`, reached: ['a0'] });
      const says = { handoffs: [{ message: `m${n}`, from: 'a3' }] };
      if (!n) Object.assign(says, more, { handoffs: [...(more.handoffs || []), ...says.handoffs] });
      w.add(at, 'poll', 'a0', {}, { ok: true, events: [event(`e${n}`, `d${n}`, says)] });
      w.add(at, 'ack', 'a0', { event: `e${n}`, delivery: `d${n}` }, OK);
      w.add(at, 'poll', 'a0', {}, { ok: true, events: [] });
    }
    w.board([6, 3], []);
    w.end([7, 4]);
  }));
  assert.deepEqual(five(() => {}), ['E2']);
  for (const who of ['person', 'a2']) {
    const cutPost = (w) => w.add([0, 0], 'post', who, { to: 'a0', replyTo: null }, CUT);
    assert.deepEqual(five(cutPost, { handoffs: [{ message: 'mx', from: who }] }), [], who);
  }
  // The same agent's own is no excuse.
  assert.deepEqual(five((w) => w.add([0, 0], 'post', 'a3', { to: 'a0', replyTo: null }, CUT), { handoffs: [{ message: 'mx', from: 'a3' }] }), ['E2']);
});

test('E2: newer news may have replaced what woke the agent first', () => {
  /** a3 finishes five tasks of a0; before the first of them, `first` had blocked it. */
  const settled = (first, looked) => rules(write((w) => {
    const ids = Array.from({ length: 5 }, (_, n) => `t${n}`);
    for (const task of ids) w.add([0, 0], 'createTask', 'a0', { after: null, to: null }, { ok: true, task, held: [] });
    w.add([0, 0], 'claim', first, { task: 't0' }, { ok: true, until: 30 * M, claimedAt: 0 });
    w.add([0, 0], 'poll', 'a0', {}, { ok: true, events: [] });
    w.add([1, 0], 'block', first, { task: 't0' }, OK);
    if (looked) {
      w.add([1, 0], 'poll', 'a0', {}, { ok: true, events: [event('ex', 'dx', { settled: [{ task: 't0', state: 'blocked' }], tasks: ['t0'] })] });
      w.add([1, 0], 'ack', 'a0', { event: 'ex', delivery: 'dx' }, OK);
    }
    ids.forEach((task, n) => {
      const at = [n + 2, 0.5 + n / 2];
      w.add(at, 'claim', 'a3', { task }, { ok: true, until: 60 * M, claimedAt: at[1] * M });
      w.add(at, 'complete', 'a3', { task }, OK);
      w.add(at, 'poll', 'a0', {}, { ok: true, events: [event(`e${n}`, `d${n}`, { settled: [{ task, state: 'done' }], tasks: [task] })] });
      w.add(at, 'ack', 'a0', { event: `e${n}`, delivery: `d${n}` }, OK);
      w.add(at, 'poll', 'a0', {}, { ok: true, events: [] });
    });
    w.board([8, 4], ids.map((task) => row('done', null, 0, 'a3', task)));
    w.end([9, 5]);
  })).filter((rule) => rule === 'E2');
  assert.deepEqual(settled('a2', false), []);
  assert.deepEqual(settled('a2', true), ['E2']); // it had heard of the block already
  assert.deepEqual(settled('a3', false), ['E2']);
});

test('D3: news that comes again in an event counts from the delivery that carries it', () => {
  /** a0 blocks a1's task twice. The event comes again, with `news` of the second. */
  const blockedTwice = (news) => rules(write((w) => {
    const blocked = { task: 't1', state: 'blocked' };
    const poll = (at, delivery, settled) => w.add(at, 'poll', 'a1', {}, { ok: true, events: [event('e1', delivery, { settled, tasks: ['t1'] })] });
    claimed(w, 'a1');
    w.add([2, 1], 'block', 'a0', { task: 't1' }, OK);
    w.board([2, 1], [row('blocked')]);
    poll([3, 2], 'd1', [blocked]);
    w.add([4, 13], 'claim', 'a0', { task: 't1' }, { ok: true, until: 43 * M, claimedAt: 13 * M });
    w.board([4, 13], [row('claimed', 'a0', 43)]);
    w.add([5, 14], 'block', 'a0', { task: 't1' }, OK);
    w.board([5, 14], [row('blocked')]);
    poll([6, 16], 'd2', news.map(() => blocked));
    w.add([6, 16], 'ack', 'a1', { event: 'e1', delivery: 'd2' }, OK);
    w.add([7, 17], 'claim', 'a1', { task: 't1' }, { ok: true, until: 47 * M, claimedAt: 17 * M });
    w.add([7, 17], 'complete', 'a1', { task: 't1' }, OK);
    w.board([7, 17], [row('done', null, 0, 'a1')]);
    w.end([8, 18]);
  }));
  assert.deepEqual(blockedTwice([1, 2]), []);
  assert.deepEqual(blockedTwice([]), ['D3']);
});

test('C3: a late release that was cut off is not blamed when the claim had run out', () => {
  const release = (minute) => rules(write((w) => {
    claimed(w);
    w.add([2, 31], 'claim', 'a1', { task: 't1' }, { ok: true, until: 61 * M, claimedAt: 31 * M });
    w.board([2, 31], [row('claimed', 'a1', 61)]);
    w.add([3, minute], 'release', 'a0', { task: 't1' }, CUT);
    w.board([3, minute], [row('open')]);
    w.end([5, 64]);
  })).filter((rule) => rule === 'C3');
  assert.deepEqual(release(62), []);
  assert.deepEqual(release(61), []);
  assert.ok(release(40).includes('C3'));
});

test('C4: the agent that made a task may hear "fine" for finishing it again, if nothing changes', () => {
  const makerToo = (notesBy) => rules(write((w) => {
    claimed(w, 'a1');
    w.add([2, 1], 'complete', 'a0', { task: 't1' }, OK);
    w.board([2, 1], [row('done', null, 0, 'a0')]);
    w.add([3, 3], 'poll', 'a1', {}, { ok: true, events: [event('e1', 'd1', { settled: [{ task: 't1', state: 'done' }], tasks: ['t1'] })] });
    w.add([3, 3], 'ack', 'a1', { event: 'e1', delivery: 'd1' }, OK);
    w.add([3, 3], 'complete', 'a1', { task: 't1' }, OK);
    w.board([3, 3], [row('done', null, 0, notesBy)]);
    w.end([4, 4]);
  }));
  assert.deepEqual(makerToo('a0'), []);
  assert.ok(makerToo('a1').includes('C4'));
});

test('D1: a claim that means to go ahead covers another by the same agent at the same moment', () => {
  const together = (override) => rules(write((w) => {
    w.add([0, 0], 'createTask', 'person', { after: null, to: null }, { ok: true, task: 't0', held: [] });
    w.add([0, 0], 'createTask', 'person', { after: 't0', to: null }, { ok: true, task: 't1', held: [] });
    w.board([0, 0], [row('open'), row('open', null, 0, null, 't0')]);
    const answer = { ok: true, until: 31 * M, claimedAt: M };
    // The plain claim is answered while the other is still under way.
    w.add([1, 1], 'claim', 'a0', { task: 't1', override: false }, answer);
    w.add([1, 1], 'claim', 'a0', { task: 't1', override }, answer, { start: 5.5 });
    w.board([1, 1], [row('claimed', 'a0', 31), row('open', null, 0, null, 't0')]);
    for (const [step, task] of [[2, 't0'], [3, 't1']]) {
      w.add([step, 2], 'claim', 'a0', { task }, { ok: true, until: 32 * M, claimedAt: 2 * M });
      w.add([step, 2], 'complete', 'a0', { task }, OK);
    }
    w.board([3, 2], [row('done', null, 0, 'a0'), row('done', null, 0, 'a0', 't0')]);
    w.end([4, 3]);
  }));
  assert.deepEqual(together(true), []);
  assert.deepEqual(together(false), ['D1', 'D1']);
});

/** a0 loses t1 to a1, `first` happens, and then a0 sends `op` and hears "fine". */
const lateFine = (op, first, after, more = {}) => rules(write((w) => {
  claimed(w);
  w.add([2, 31], 'claim', 'a1', { task: 't1' }, { ok: true, until: 61 * M, claimedAt: 31 * M });
  w.board([2, 31], [row('claimed', 'a1', 61)]);
  first(w);
  w.add([4, 63], op, 'a0', { task: 't1' }, OK, more);
  w.board([4, 63], [after]);
  if (after.state !== 'done') {
    w.add([5, 100], 'claim', 'a1', { task: 't1' }, { ok: true, until: 130 * M, claimedAt: 100 * M });
    w.add([5, 100], 'complete', 'a1', { task: 't1' }, OK);
    w.board([5, 100], [row('done', null, 0, 'a1')]);
  }
  w.end([6, 101]);
}));
const nothing = (w) => w.board([3, 62], [row('claimed', 'a1', 61)]);
const swept = (w) => { w.add([3, 62], 'tick', 'server', {}, OK); w.board([3, 62], [row('open')]); };
const renewed = (w) => {
  w.add([3, 40], 'claim', 'a1', { task: 't1' }, { ok: true, until: 70 * M, claimedAt: 40 * M });
  w.board([3, 40], [row('claimed', 'a1', 70)]);
};
const ended = (op, state) => (w) => { w.add([3, 32], op, 'a1', { task: 't1' }, OK); w.board([3, 32], [row(state, null, 0, op === 'complete' ? 'a1' : null)]); };

test('a yes to something that is already so blames nobody', () => {
  // Free again, because the claim ran out or was given up, or blocked already.
  assert.deepEqual(lateFine('release', swept, row('open')), []);
  assert.deepEqual(lateFine('release', nothing, row('claimed', 'a1', 61)), []);
  assert.deepEqual(lateFine('release', ended('release', 'open'), row('open')), []);
  assert.deepEqual(lateFine('block', ended('block', 'blocked'), row('blocked')), []);
});
test('S1: a yes to something that was not carried out is reported', () => {
  assert.deepEqual(lateFine('release', ended('complete', 'done'), row('done', null, 0, 'a1')), ['S1']);
  assert.deepEqual(lateFine('release', renewed, row('claimed', 'a1', 70)), ['S1']);
  assert.deepEqual(lateFine('complete', renewed, row('claimed', 'a1', 70)), ['S1']);
  assert.deepEqual(lateFine('block', swept, row('open')), ['S1']);
  assert.deepEqual(lateFine('setNotes', swept, row('open')), ['S1']);
  // One that did change something is still judged by what it did.
  assert.deepEqual(lateFine('release', renewed, row('open')), ['C3', 'C2']);
});

test('C2: renewing keeps a claim for the turn that made it, and maybe not for the next turn of that event', () => {
  const keeps = (back) => rules(write((w) => {
    const poll = (at, delivery) => w.add(at, 'poll', 'a0', {}, { ok: true, events: [event('e1', delivery)] });
    poll([0, 0], 'd1');
    claimed(w);
    if (back) {
      w.add([2, 1], 'handBack', 'a0', { deliveries: [{ event: 'e1', delivery: 'd1' }] }, { ok: true, returned: ['e1'] });
      poll([3, 2], 'd2');
    }
    const delivery = back ? 'd2' : 'd1';
    w.add([4, 3], 'renew', 'a0', { deliveries: [{ event: 'e1', delivery }] }, { ok: true, renewed: ['e1'] });
    // The claim still ends when it was going to.
    w.board([4, 3], [row('claimed', 'a0', 30)]);
    w.add([5, 4], 'complete', 'a0', { task: 't1' }, OK);
    w.add([5, 4], 'ack', 'a0', { event: 'e1', delivery }, OK);
    w.board([5, 4], [row('done', null, 0, 'a0')]);
    w.end([6, 5]);
  }));
  assert.deepEqual(keeps(true), []);
  assert.deepEqual(keeps(false), ['C2']);
});

test('C3: older notes that show again when a finished task is put back blame nobody', () => {
  /** a0 lost the task and its new notes are cut off, while a2 holds the task. */
  const notesOf = (writer, putBack) => rules(write((w) => {
    claimed(w);
    w.add([2, 1], 'setNotes', 'a0', { task: 't1' }, OK);
    w.board([2, 1], [row('claimed', 'a0', 30, 'a0')]);
    w.add([3, 31], 'claim', 'a1', { task: 't1' }, { ok: true, until: 61 * M, claimedAt: 31 * M });
    w.add([3, 31], 'setNotes', 'a1', { task: 't1' }, OK);
    w.board([3, 31], [row('claimed', 'a1', 61, 'a1')]);
    if (putBack) {
      w.add([4, 32], 'complete', 'a1', { task: 't1' }, OK);
      w.board([4, 32], [row('done', null, 0, 'a1')]);
    }
    w.add([5, 33], 'release', 'a1', { task: 't1' }, OK);
    w.add([5, 33], 'claim', 'a2', { task: 't1' }, { ok: true, until: 63 * M, claimedAt: 33 * M });
    w.add([5, 33], 'setNotes', 'a0', { task: 't1' }, CUT);
    w.board([5, 33], [row('claimed', 'a2', 63, writer)]);
    w.add([6, 34], 'complete', 'a2', { task: 't1' }, OK);
    w.board([6, 34], [row('done', null, 0, 'a2')]);
    w.end([7, 35]);
  }));
  assert.deepEqual(notesOf('a0', true), []);
  assert.deepEqual(notesOf('a0', false), ['C3']);
  assert.deepEqual(notesOf('a1', false), []);
});

test('C2: a renewal keeps no claim that was made without its event', () => {
  /** a0 claims t1 with no event in hand, gets one later and renews that. */
  const renewedTo = (minute, first = { ok: true, events: [] }) => rules(write((w) => {
    w.add([0, 0], 'poll', 'a0', {}, first);
    claimed(w);
    w.add([2, 5], 'poll', 'a0', {}, { ok: true, events: [event('e1', 'd1')] });
    w.add([3, 14], 'renew', 'a0', { deliveries: [{ event: 'e1', delivery: 'd1' }] }, { ok: true, renewed: ['e1'] });
    w.board([3, 14], [row('claimed', 'a0', minute)]);
    w.add([4, 15], 'complete', 'a0', { task: 't1' }, OK);
    w.add([4, 15], 'ack', 'a0', { event: 'e1', delivery: 'd1' }, OK);
    w.board([4, 15], [row('done', null, 0, 'a0')]);
    w.end([5, 16]);
  }));
  assert.deepEqual(renewedTo(30), []);
  assert.deepEqual(renewedTo(44), ['C2']);
  // A look that was cut off may have given it the event before the claim.
  assert.deepEqual(renewedTo(44, CUT), []);
});

test('E3: a task that its finisher put back has to be finished again, and so has what waits on it', () => {
  const putBackBy = (who, after = null) => rules(write((w) => {
    claimed(w);
    const rows = (state) => [row(state, null, 0, 'a0'), ...(after ? [row('open', null, 0, null, 't2')] : [])];
    if (after) w.add([1, 0], 'createTask', 'person', { after, to: null }, { ok: true, task: 't2', held: [] });
    w.add([2, 1], 'complete', 'a0', { task: 't1' }, OK);
    w.board([2, 1], rows('done'));
    w.add([3, 2], 'release', who, { task: 't1' }, OK);
    w.board([3, 2], rows('open'));
    w.end([4, 3]);
  }));
  assert.deepEqual(putBackBy('a0'), ['E3']);
  assert.deepEqual(putBackBy('a0', 't1'), ['E3', 'E3']);
  // What C4 has reported isn't reported twice, and neither is what waits on it.
  assert.deepEqual(putBackBy('a1', 't1'), ['C4']);
});

test('D2: an agent need not hear that its task can start once somebody has claimed it', () => {
  /** t2 is a1's and waits for t1. After the finish `who` claims it, and a1 has a turn that says nothing of it. */
  const unsaid = (who, turnFirst) => rules(write((w) => {
    claimed(w);
    w.add([1, 0], 'createTask', 'person', { after: 't1', to: 'a1' }, { ok: true, task: 't2', held: [] });
    w.add([2, 1], 'complete', 'a0', { task: 't1' }, OK);
    const rows = (second) => [row('done', null, 0, 'a0'), second];
    w.board([2, 1], rows(row('open', null, 0, null, 't2')));
    if (turnFirst) w.add([3, 2], 'poll', 'a1', {}, { ok: true, events: [] });
    w.add([4, 3], 'claim', who, { task: 't2' }, { ok: true, until: 33 * M, claimedAt: 3 * M });
    w.board([4, 3], rows(row('claimed', who, 33, null, 't2')));
    w.add([5, 4], 'poll', 'a1', {}, { ok: true, events: [] });
    w.add([6, 5], 'complete', who, { task: 't2' }, OK);
    w.board([6, 5], rows(row('done', null, 0, who, 't2')));
    w.end([7, 6]);
  }));
  for (const who of ['a1', 'a2']) {
    assert.deepEqual(unsaid(who, false), []);
    assert.deepEqual(unsaid(who, true), ['D2']);
  }
});

/**
 * t2 is a1's and waits for t1, which a0 finishes with this answer. Then come `next`, each
 * a minute after the last: 'person' writes to a1, 'turn' is a turn of a1 that says nothing
 * of t2, 'told' one that does, and 'claim' is a1 taking t2. 'finished again' is a0
 * sending another finish of t1 that gets no answer, and 'put back' is a0 opening t1
 * again and claiming it.
 */
const afterFinish = (answer, next, limitsToo) => rules(write((w) => {
  claimed(w, 'a0');
  w.add([1, 0], 'createTask', 'person', { after: 't1', to: 'a1' }, { ok: true, task: 't2', held: [] });
  w.add([2, 1], 'complete', 'a0', { task: 't1' }, answer);
  let second = row('open', null, 0, null, 't2');
  let first = row('done', null, 0, 'a0');
  const board = (at) => w.board(at, [first, second]);
  board([2, 1]);
  next.forEach((what, n) => {
    const at = [n + 3, n + 2];
    const id = `e${n}`;
    if (what === 'person') {
      w.add(at, 'post', 'person', { to: 'a1' }, { ok: true, message: `m${n}`, reached: ['a1'] });
    } else if (what === 'finished again') {
      w.add(at, 'complete', 'a0', { task: 't1' }, CUT);
      first = row('done', null, 0, 'a0');
      board(at);
    } else if (what === 'put back') {
      w.add(at, 'release', 'a0', { task: 't1' }, OK);
      first = row('open');
      board(at);
      w.add(at, 'claim', 'a0', { task: 't1' }, { ok: true, until: (n + 32) * M, claimedAt: (n + 2) * M });
      first = row('claimed', 'a0', n + 32);
      board(at);
    } else if (what === 'claim') {
      w.add(at, 'claim', 'a1', { task: 't2' }, { ok: true, until: (n + 32) * M, claimedAt: (n + 2) * M });
      second = row('claimed', 'a1', n + 32, null, 't2');
      board(at);
    } else {
      const handoffs = next[n - 1] === 'person' ? [{ message: `m${n - 1}`, from: 'person' }] : [];
      const finished = what === 'told' ? [{ task: 't2', after: 't1' }] : [];
      w.add(at, 'poll', 'a1', {}, { ok: true, events: handoffs.length || finished.length ? [event(id, `d${n}`, { handoffs, finished })] : [] });
      if (handoffs.length || finished.length) w.add(at, 'ack', 'a1', { event: id, delivery: `d${n}` }, OK);
    }
  });
  const at = [next.length + 3, next.length + 2];
  if (second.state === 'open') w.add(at, 'claim', 'a1', { task: 't2' }, { ok: true, until: (next.length + 32) * M, claimedAt: (next.length + 2) * M });
  w.add(at, 'complete', 'a1', { task: 't2' }, OK);
  second = row('done', null, 0, 'a1', 't2');
  board(at);
  w.end([next.length + 4, next.length + 3]);
}, limitsToo));
const HELD = { ok: true, held: ['a1'] };
test('D2: news that a task can start, once it was kept back, is due when a person has written', () => {
  assert.deepEqual(afterFinish(OK, ['turn']), ['D2']);
  assert.deepEqual(afterFinish(HELD, ['turn']), []);
  assert.deepEqual(afterFinish(HELD, ['turn', 'claim', 'person', 'turn']), []);
  assert.deepEqual(afterFinish(HELD, ['turn', 'person', 'turn']), ['D2']);
  assert.deepEqual(afterFinish(HELD, ['turn', 'person', 'told']), []);
  // Another agent's wake was kept back, and not this one's.
  assert.deepEqual(afterFinish({ ok: true, held: ['a0'] }, ['turn']), ['D2']);
});
test('D2: a finish that got no answer may have kept the news back, on a server that states it may', () => {
  const mayWait = { startNewsMayWait: true };
  assert.deepEqual(afterFinish(CUT, ['turn']), ['D2']);
  assert.deepEqual(afterFinish(CUT, ['turn'], mayWait), []);
  assert.deepEqual(afterFinish(CUT, ['turn', 'person', 'turn'], mayWait), ['D2']);
  // It says so whenever it can.
  assert.deepEqual(afterFinish(OK, ['turn'], mayWait), ['D2']);
  // By then t1 was done, so that finish has kept nothing back.
  assert.deepEqual(afterFinish(OK, ['finished again', 'turn'], mayWait), ['D2']);
  // Unless t1 was put back before that. Then it's a finish like any other.
  assert.deepEqual(afterFinish(OK, ['put back', 'finished again', 'turn'], mayWait), []);
});
test('D2: news that was kept back is still told only once', () => {
  assert.deepEqual(afterFinish(OK, ['told', 'told']), ['D2']);
  assert.deepEqual(afterFinish(HELD, ['told', 'told']), ['D2']);
  assert.deepEqual(afterFinish(HELD, ['told', 'person', 'told']), ['D2']);
});

test('C2: a second claim that was cut off takes nothing from the turn that has said it is done with the event', () => {
  const renewedTo = (minute) => rules(write((w) => {
    w.add([0, 0], 'poll', 'a0', {}, { ok: true, events: [event('e1', 'd1')] });
    claimed(w);
    w.add([2, 1], 'ack', 'a0', { event: 'e1', delivery: 'd1', checkpoint: true }, OK);
    w.add([3, 2], 'claim', 'a0', { task: 't1' }, CUT);
    w.board([3, 2], [row('claimed', 'a0', 30)]);
    w.add([4, 10], 'renew', 'a0', { deliveries: [{ event: 'e1', delivery: 'd1' }] }, { ok: true, renewed: ['e1'] });
    w.board([4, 10], [row('claimed', 'a0', minute)]);
    w.add([5, 11], 'complete', 'a0', { task: 't1' }, OK);
    w.board([5, 11], [row('done', null, 0, 'a0')]);
    w.end([6, 12]);
  }));
  assert.deepEqual(renewedTo(40), []);
  // It said that the renewal worked, and the claim still ends when it was going to.
  assert.deepEqual(renewedTo(30), ['C2']);
});

test('H4: an old delivery may close its event until the event is handed out again', () => {
  const late = (op, args, answer, again) => rules(write((w) => {
    const poll = (at, delivery) => w.add(at, 'poll', 'a0', {}, { ok: true, events: [event('e1', delivery)] });
    poll([1, 0], 'd1');
    w.add([2, 1], 'handBack', 'a0', { deliveries: [{ event: 'e1', delivery: 'd1' }] }, { ok: true, returned: ['e1'] });
    if (again) poll([3, 2], 'd2');
    w.add([4, 3], op, 'a0', args, answer);
    if (op !== 'ack') { poll([5, 14], 'd3'); w.add([5, 14], 'ack', 'a0', { event: 'e1', delivery: 'd3' }, OK); }
    w.board([5, 14], []);
    w.end([6, 15]);
  }));
  const deliveries = [{ event: 'e1', delivery: 'd1' }];
  for (const [op, args, answer] of [['ack', { event: 'e1', delivery: 'd1' }, OK],
    ['renew', { deliveries }, { ok: true, renewed: ['e1'] }], ['handBack', { deliveries }, { ok: true, returned: ['e1'] }]]) {
    assert.deepEqual(late(op, args, answer, false), [], op);
    assert.deepEqual(late(op, args, answer, true), ['H4'], op);
  }
});

/** e1 goes back and comes again; `then` is what it, and maybe a second event, says then. */
const comesAgain = (first, ...then) => write((w) => {
  for (const by of ['person', 'a1']) w.add([0, 0], 'createTask', by, { after: null, to: 'a0' }, { ok: true, task: by === 'a1' ? 't2' : 't1', held: [] });
  w.add([0, 0], 'post', 'person', { to: 'a0' }, { ok: true, message: 'm1', reached: ['a0'], held: [], refused: [] });
  w.add([1, 0], 'poll', 'a0', {}, { ok: true, events: [event('e1', 'd1', first)] });
  w.add([2, 1], 'handBack', 'a0', { deliveries: [{ event: 'e1', delivery: 'd1' }] }, { ok: true, returned: ['e1'] });
  w.add([3, 2], 'poll', 'a0', {}, { ok: true, events: then.map((more, n) => event(`e${n + 1}`, `d${n + 2}`, more)) });
  for (const [n] of then.entries()) w.add([3, 2], 'ack', 'a0', { event: `e${n + 1}`, delivery: `d${n + 2}` }, OK);
  w.board([3, 2], []);
  w.end([4, 3]);
});
const m1 = [{ message: 'm1', from: 'person' }];
test('H6: an event that comes again holds no news that it did not hold before', () => {
  const news = { handoffs: m1, tasks: ['t1'], newTasks: ['t1'] };
  assert.deepEqual(comesAgain(news, news), []);
  // A list of open tasks may be brought up to date, and old news may go.
  assert.deepEqual(comesAgain(news, { handoffs: m1, tasks: ['t1', 't2'], newTasks: [] }), []);
  assert.deepEqual(comesAgain({ ...news, handoffs: [] }, news).map((one) => [one.rule, one.kind]), [['H6', undefined]]);
  for (const more of [{ newTasks: ['t1', 't2'] }, { news: ['t2 was changed'] }]) {
    assert.deepEqual(comesAgain(news, { ...news, ...more }).map((one) => [one.rule, one.kind]), [['H6', 'task-news-in-an-old-event']]);
  }
});
test('H2: one new task travels in one event, and a reminder of it in another', () => {
  const news = { handoffs: m1, tasks: ['t1'], newTasks: ['t1'] };
  const again = (newTasks) => comesAgain(news, news, { tasks: ['t1'], newTasks }).map((one) => one.rule);
  assert.deepEqual(again([]), []);
  assert.deepEqual(again(undefined), []);
  assert.deepEqual(again(['t1']), ['H2']);
});

test('a create that is sent again may answer with the first task', () => {
  assert.deepEqual(rules(write((w) => {
    const create = (step) => w.add([step, step], 'createTask', 'a1', { after: null, to: 'a0', source: 's1', title: 'one' }, { ok: true, task: 't1', held: [] });
    create(0);
    w.board([0, 0], [row('open')]);
    w.add([1, 1], 'claim', 'a0', { task: 't1' }, { ok: true, until: 31 * M, claimedAt: M });
    w.add([1, 1], 'complete', 'a0', { task: 't1' }, OK);
    w.board([1, 1], [row('done', null, 0, 'a0')]);
    create(2);
    w.board([2, 2], [row('done', null, 0, 'a0')]);
    w.add([3, 3], 'poll', 'a1', {}, { ok: true, events: [event('e1', 'd1', { settled: [{ task: 't1', state: 'done' }] })] });
    w.add([3, 3], 'ack', 'a1', { event: 'e1', delivery: 'd1' }, OK);
    w.end([4, 4]);
  })), []);
});

test('C2: a claim that was cut off may have given a task back to the agent that let it go', () => {
  const again = (claims, until = 40) => rules(write((w) => {
    claimed(w);
    w.add([2, 1], 'release', 'a0', { task: 't1' }, OK);
    w.board([2, 1], [row('open')]);
    // Copies of one request, under way together: each may be the one that landed.
    for (let n = 0; n < claims; n += 1) w.add([3, 10], 'claim', 'a0', { task: 't1' }, CUT, { start: 12.1 + n / 10, end: 12.5 + n / 10 });
    w.board([3, 10], [row('claimed', 'a0', until)]);
    w.add([4, 11], 'claim', 'a0', { task: 't1' }, { ok: true, until: 41 * M, claimedAt: 11 * M });
    w.add([4, 11], 'complete', 'a0', { task: 't1' }, OK);
    w.board([4, 11], [row('done', null, 0, 'a0')]);
    w.end([5, 12]);
  }));
  assert.deepEqual(again(2), []);
  assert.deepEqual(again(0), ['C2']);
  // The board has shown since that nobody has the task: that claim gives it to no one now.
  const later = (first) => rules(write((w) => {
    claimed(w);
    w.add([2, 1], 'release', 'a0', { task: 't1' }, OK);
    w.board([2, 1], [row('open')]);
    w.add([3, 10], 'claim', 'a0', { task: 't1' }, CUT);
    if (first) w.add([3, 10], 'release', 'a0', { task: 't1' }, CUT);
    w.board([3, 10], [first || row('open')]);
    w.board([4, 11], [row('claimed', 'a0', 40)]);
    w.add([5, 12], 'claim', 'a0', { task: 't1' }, { ok: true, until: 42 * M, claimedAt: 12 * M });
    w.add([5, 12], 'complete', 'a0', { task: 't1' }, OK);
    w.board([5, 12], [row('done', null, 0, 'a0')]);
    w.end([6, 13]);
  }));
  assert.deepEqual(later(row('open')), ['C2']);
  assert.deepEqual(later(row('claimed', 'a0', 40)), []);
});
test('D1: a claim that was cut off may have said that it means to go ahead', () => {
  const after = (override, op, answer, between = null) => rules(write((w) => {
    w.add([0, 0], 'createTask', 'person', { after: null, to: null }, { ok: true, task: 't0', held: [] });
    w.add([0, 0], 'createTask', 'person', { after: 't0', to: null }, { ok: true, task: 't1', held: [] });
    w.board([0, 0], [row('open'), row('open', null, 0, null, 't0')]);
    for (let n = 0; n < 2; n += 1) w.add([1, 1], 'claim', 'a0', { task: 't1', override }, CUT, { start: 6.1 + n / 10, end: 6.5 + n / 10 });
    w.board([1, 1], [row('claimed', 'a0', 31), row('open', null, 0, null, 't0')]);
    if (between) {
      w.add([1, 1], 'release', 'a0', { task: 't1' }, CUT);
      w.board([1, 1], [between, row('open', null, 0, null, 't0')]);
    }
    w.add([2, 2], op, 'a0', { task: 't1' }, answer);
    w.board([2, 2], [row('claimed', 'a0', 32), row('open', null, 0, null, 't0')]);
    for (const task of ['t0', 't1']) {
      w.add([3, 3], 'claim', 'a1', { task }, task === 't0' ? { ok: true, until: 33 * M, claimedAt: 3 * M } : { ok: false, reason: 'held', heldBy: 'a0' });
      w.add([3, 3], 'complete', task === 't0' ? 'a1' : 'a0', { task }, OK);
    }
    w.board([3, 3], [row('done', null, 0, 'a0'), row('done', null, 0, 'a1', 't0')]);
    w.end([4, 4]);
  }));
  const claim = { ok: true, until: 32 * M, claimedAt: M };
  assert.deepEqual(after(true, 'note', { ok: true, held: true }), []);
  assert.deepEqual(after(true, 'claim', claim), []);
  assert.deepEqual(after(false, 'note', { ok: true, held: true }), ['D1']);
  assert.deepEqual(after(false, 'claim', claim), ['D1']);
  // Once the board has shown the task open, that word counts no more.
  assert.deepEqual(after(true, 'claim', claim, row('open')), ['D1']);
  assert.deepEqual(after(true, 'claim', claim, row('claimed', 'a0', 31)), []);
});

test('C1: the claim that was answered last may have come first', () => {
  // a0 holds t1. It claims it again and lets it go, while a1 claims it.
  const both = ({ op = 'block', start = 8.3, end = 8.6, holder = 'a1' } = {}) => rules(write((w) => {
    claimed(w);
    w.add([2, 1], 'claim', 'a0', { task: 't1' }, { ok: true, until: 31 * M, claimedAt: M }, { start: 8.1, end: 8.8 });
    if (op) w.add([2, 1], op, 'a0', { task: 't1' }, OK, { start, end });
    w.add([2, 1], 'claim', 'a1', { task: 't1' }, { ok: true, until: 31 * M, claimedAt: M }, { start: 8.2, end: 8.7 });
    w.board([2, 1], [row('claimed', holder, 31)]);
    w.add([3, 2], 'complete', holder, { task: 't1' }, OK);
    w.board([3, 2], [row('done', null, 0, holder)]);
    w.end([4, 3]);
  }));
  assert.deepEqual(both(), []);
  assert.deepEqual(both({ op: 'release' }), []);
  // Nothing let the task go between the two claims.
  assert.ok(both({ op: null }).includes('C1'));
  assert.ok(both({ op: 'setNotes' }).includes('C1'));
  // a0 let it go before it claimed it again, and a1 has not let it go since.
  assert.ok(both({ start: 7.5, end: 8.05, holder: 'a0' }).includes('C1'));
  // The task is a1's, and the board says otherwise.
  assert.ok(both({ holder: 'a0' }).includes('C2'));
});

test('C1, C2, C3: the first claim may be let go by the maker, and the other finish at once', () => {
  // As above, but `by` lets the task go, `maker` made it, and a1 may finish it in the same moment.
  const both = ({ maker = 'person', by = 'a0', finishes = false, holder = 'a1' }) => rules(write((w) => {
    claimed(w, maker);
    w.add([2, 1], 'claim', 'a0', { task: 't1' }, { ok: true, until: 31 * M, claimedAt: M }, { start: 8.1, end: 8.8 });
    w.add([2, 1], 'release', by, { task: 't1' }, OK, { start: 8.3, end: 8.6 });
    w.add([2, 1], 'claim', 'a1', { task: 't1' }, { ok: true, until: 31 * M, claimedAt: M }, { start: 8.2, end: 8.65 });
    if (finishes) w.add([2, 1], 'complete', 'a1', { task: 't1' }, OK, { start: 8.66, end: 8.7 });
    w.board([2, 1], [finishes ? row('done', null, 0, 'a1') : row('claimed', holder, 31)]);
    if (!finishes) {
      w.add([3, 2], 'complete', holder, { task: 't1' }, OK);
      w.board([3, 2], [row('done', null, 0, holder)]);
    }
    w.end([4, 3]);
  }));
  assert.deepEqual(both({}), []);
  assert.deepEqual(both({ maker: 'a0' }), []);
  assert.deepEqual(both({ maker: 'a2', by: 'a2' }), []);
  assert.deepEqual(both({ finishes: true }), []);
  // Nobody who may do so let it go: a3 neither holds it nor made it.
  assert.ok(both({ by: 'a3' }).includes('C1'));
});

test('C3: after both let go, the first may claim it again and finish it at once', () => {
  const round = (again) => rules(write((w) => {
    claimed(w);
    w.add([2, 1], 'release', 'a0', { task: 't1' }, OK, { start: 8.1, end: 8.3 });
    w.add([2, 1], 'claim', 'a1', { task: 't1' }, { ok: true, until: 31 * M, claimedAt: M }, { start: 8.2, end: 8.4 });
    if (again) w.add([2, 1], 'claim', 'a0', { task: 't1' }, { ok: true, until: 31 * M, claimedAt: M }, { start: 8.25, end: 8.7 });
    w.add([2, 1], 'release', 'a1', { task: 't1' }, OK, { start: 8.5, end: 8.6 });
    w.add([2, 1], 'complete', 'a0', { task: 't1' }, OK, { start: 8.8, end: 8.9 });
    w.board([2, 1], [row('done', null, 0, 'a0')]);
    w.end([3, 2]);
  }));
  assert.deepEqual(round(true), []);
  assert.deepEqual(round(false), ['C3']);
});

test('C2, C3: what the first finishes in a later round says nothing about who claimed last', () => {
  const later = (maker) => rules(write((w) => {
    claimed(w, maker);
    w.add([2, 1], 'claim', 'a0', { task: 't1' }, { ok: true, until: 31 * M, claimedAt: M }, { start: 8.1, end: 8.8 });
    w.add([2, 1], 'release', maker, { task: 't1' }, OK, { start: 8.3, end: 8.6 });
    w.add([2, 1], 'claim', 'a1', { task: 't1' }, { ok: true, until: 31 * M, claimedAt: M }, { start: 8.2, end: 8.7 });
    w.board([2, 1], [row('claimed', 'a1', 31)]);
    w.add([3, 2], 'release', 'a1', { task: 't1' }, OK);
    w.board([3, 2], [row('open')]);
    w.add([4, 3], 'claim', 'a0', { task: 't1' }, { ok: true, until: 33 * M, claimedAt: 3 * M });
    w.board([4, 3], [row('claimed', 'a0', 33)]);
    w.add([5, 4], 'complete', 'a0', { task: 't1' }, OK);
    w.board([5, 4], [row('done', null, 0, 'a0')]);
    w.end([6, 5]);
  }));
  assert.deepEqual(later('a0'), []);
  assert.deepEqual(later('a2'), []);
});

test('C4: a finish that got no answer counts only if it can have landed when the board showed it', () => {
  const rounds = (first) => rules(write((w) => {
    claimed(w);
    // The first is cut off too, next to a claim, and the board says that it didn't land.
    w.add([2, 1], 'complete', 'a0', { task: 't1' }, CUT, { start: 8.1, end: 8.5 });
    w.add([2, 1], 'claim', 'a0', { task: 't1' }, CUT, { start: 8.2, end: 8.6 });
    w.board([2, 1], [first]);
    for (let n = 0; n < 2; n += 1) w.add([3, 2], 'complete', 'a0', { task: 't1' }, CUT, { start: 14.1 + n / 10, end: 14.5 + n / 10, request: 50 });
    w.board([3, 2], [row('done', null, 0, 'a0')]);
    w.add([4, 3], 'complete', 'a0', { task: 't1' }, OK, { request: 50 });
    w.board([4, 3], [row('done', null, 0, 'a0')]);
    w.end([5, 4]);
  }));
  assert.deepEqual(rounds(row('claimed', 'a0', 31)), []);
});

test('D3: the news of a finish that got no answer is owed once the board has shown it', () => {
  const heard = (news, more = () => {}, after = () => {}) => rules(write((w) => {
    claimed(w, 'a1');
    more(w);
    for (let n = 0; n < 2; n += 1) w.add([2, 1], 'complete', 'a0', { task: 't1' }, CUT, { request: 50 });
    w.board([2, 1], [row('done', null, 0, 'a0')]);
    w.add([3, 2], 'complete', 'a0', { task: 't1' }, OK, { request: 50 });
    w.board([3, 2], [row('done', null, 0, 'a0')]);
    w.add([4, 8], 'poll', 'a1', {}, { ok: true, events: news ? [event('e1', 'd1', { settled: [{ task: 't1', state: 'done' }] })] : [] });
    if (news) w.add([4, 8], 'ack', 'a1', { event: 'e1', delivery: 'd1' }, OK);
    after(w);
    w.end([5, 9]);
  }));
  assert.deepEqual(heard(true), []);
  assert.deepEqual(heard(false), ['D3']);
  // Its news may have been held back, which a finish with no answer can't say, until its maker knew.
  assert.deepEqual(heard(false, () => {}, (w) => w.add([4, 8], 'complete', 'a1', { task: 't1' }, OK)), []);
  // Its maker may have finished it itself, and a0 have written the notes.
  assert.deepEqual(heard(false, (w) => w.add([2, 1], 'complete', 'a1', { task: 't1' }, CUT)), []);
});

test('C4, D2: a finish that got no answer is the finish, once the board has shown it', () => {
  // Two copies of one request were cut off, so neither is known to have landed.
  const cutOff = (shown, { again = 'a0', notesBy = 'a0' } = {}) => rules(write((w) => {
    claimed(w, 'a1');
    for (let n = 0; n < 2; n += 1) w.add([2, 1], 'complete', 'a0', { task: 't1' }, CUT, { start: 8.1 + n / 10, end: 8.5 + n / 10, request: 50 });
    w.board([2, 1], [shown]);
    w.add([3, 2], 'createTask', 'person', { after: 't1', to: 'a2' }, { ok: true, task: 't2', held: [] });
    w.board([3, 2], [shown, row('open', null, 0, null, 't2')]);
    // The agent that made the task hears "fine", and then its finisher does.
    w.add([4, 3], 'complete', 'a1', { task: 't1' }, OK, { request: 60 });
    w.add([5, 4], 'complete', again, { task: 't1' }, OK, { request: 50 });
    w.board([5, 4], [row('done', null, 0, notesBy), row('open', null, 0, null, 't2')]);
    w.add([6, 5], 'poll', 'a2', {}, { ok: true, events: [] });
    w.add([6, 5], 'claim', 'a2', { task: 't2' }, { ok: true, until: 35 * M, claimedAt: 5 * M });
    w.add([6, 5], 'complete', 'a2', { task: 't2' }, OK);
    w.board([6, 5], [row('done', null, 0, notesBy), row('done', null, 0, 'a2', 't2')]);
    w.end([7, 6]);
  }));
  const done = row('done', null, 0, 'a0');
  assert.deepEqual(cutOff(done), []);
  // Neither had landed: a1's was the finish, t2 was waiting for it, and a0's was a second one.
  assert.deepEqual(cutOff(row('claimed', 'a0', 30), { notesBy: 'a1' }), ['D2', 'C4']);
  assert.ok(cutOff(done, { again: 'a3', notesBy: 'a3' }).includes('C4'));
});

test('C4: of two finishes at the same moment, the notes tell which came first', () => {
  /** a0 holds a1's task. a1 hears "fine" first, and `notesBy` is what the board says. */
  const both = (notesBy, other = 'a1') => rules(write((w) => {
    claimed(w, 'a1');
    w.add([2, 1], 'complete', 'a0', { task: 't1' }, OK, { start: 8.1, end: 8.6 });
    w.add([2, 1], 'complete', other, { task: 't1' }, OK, { start: 8.2, end: 8.5 });
    w.board([2, 1], [row('done', null, 0, notesBy)]);
    w.add([3, 3], 'poll', 'a1', {}, { ok: true, events: [event('e1', 'd1', { settled: [{ task: 't1', state: 'done' }] })] });
    w.add([3, 3], 'ack', 'a1', { event: 'e1', delivery: 'd1' }, OK);
    w.end([4, 4]);
  }));
  assert.deepEqual(both('a0'), []);
  assert.ok(both('a1').includes('C4'));
  assert.ok(both('a0', 'a2').includes('C4'));
});

/** Five hand-offs from a3 to a0, one a look. The first event also names a task `id`. */
const withNewTask = (id, before) => rules(write((w) => {
  w.add([0, 0], 'poll', 'a0', {}, { ok: true, events: [] });
  before(w);
  for (let n = 0; n < 5; n += 1) {
    w.add([n + 1, n / 2], 'post', 'a3', { to: 'a0', replyTo: null }, { ok: true, message: `m${n}`, reached: ['a0'] });
    w.add([n + 1, n / 2], 'poll', 'a0', {}, {
      ok: true, events: [event(`e${n}`, `d${n}`, { handoffs: [{ message: `m${n}`, from: 'a3' }], ...(n || !id ? {} : { tasks: [id], newTasks: [id] }) })],
    });
    w.add([n + 1, n / 2], 'ack', 'a0', { event: `e${n}`, delivery: `d${n}` }, OK);
    w.add([n + 1, n / 2], 'poll', 'a0', {}, { ok: true, events: [] });
  }
  // The same create sent again may answer with the task that the first one made.
  if (id === 't9') w.add([6, 3], 'createTask', 'a2', { after: null, to: 'a0' }, { ok: true, task: 't9', held: [] }, { request: 5 });
  w.board([6, 3], []);
  w.end([7, 4]);
}));
test('E2: a new task from a create that was cut off may have started the event', () => {
  const cutBy = (who, to = 'a0') => (w) => w.add([0, 0], 'createTask', who, { after: null, to }, CUT, { request: 5 });
  assert.deepEqual(withNewTask('tx', cutBy('person')), []);
  assert.deepEqual(withNewTask('tx', cutBy('a2')), []);
  assert.deepEqual(withNewTask('t9', cutBy('a2')), []);
  assert.deepEqual(withNewTask(null, cutBy('a2')), ['E2']);
  assert.deepEqual(withNewTask('tx', cutBy('a2', 'a1')), ['E2']);
});

test('E2: each timer excuses one event of a look, whichever it is', () => {
  const away = (posts, ...timers) => rules(write((w) => {
    w.add([0, 0], 'poll', 'a0', {}, { ok: true, events: [] });
    for (const op of timers) w.add([0, 0], op, 'server', op === 'schedule' ? { to: 'a0' } : {}, OK);
    posts.forEach((from, n) => w.add([n + 1, n / 4], 'post', from, { to: 'a0', replyTo: null }, { ok: true, message: `m${n}`, reached: ['a0'] }));
    w.add([11, 3], 'poll', 'a0', {}, { ok: true, events: posts.map((from, n) => event(`e${n}`, `d${n}`, { handoffs: [{ message: `m${n}`, from }] })) });
    posts.forEach((_, n) => w.add([11, 3], 'ack', 'a0', { event: `e${n}`, delivery: `d${n}` }, OK));
    w.board([12, 3], []);
    w.end([13, 4]);
  }));
  const five = Array(5).fill('a3');
  assert.deepEqual(away(five), ['E2']);
  assert.deepEqual(away(five, 'tick'), []);
  assert.deepEqual(away(['a2', ...five], 'tick'), []);
  assert.deepEqual(away([...five, 'a3'], 'tick'), ['E2']);
  assert.deepEqual(away([...five, ...five].slice(1), 'tick'), ['E2']);
  // The agent's own scheduled turn and a reminder can both be waiting.
  assert.deepEqual(away([...five, 'a3'], 'tick', 'schedule'), []);
  assert.deepEqual(away([...five, 'a3', 'a3'], 'tick', 'schedule'), ['E2']);
});

/** a0 lost t1 to a1, whose hold is over too. a0's write lands, with `more` in the same round. */
const lateWrite = (op, before, after, more = () => {}, finished = true) => rules(write((w) => {
  claimed(w);
  w.add([2, 31], 'claim', 'a1', { task: 't1' }, { ok: true, until: 61 * M, claimedAt: 31 * M });
  w.board([2, 31], [row('claimed', 'a1', 61)]);
  if (before.state === 'blocked') w.add([3, 32], 'block', 'a1', { task: 't1' }, OK);
  else w.add([3, 62], 'tick', 'server', {}, OK);
  w.board([3, 62], [before]);
  more(w);
  w.add([4, 63], op, 'a0', { task: 't1' }, OK);
  w.board([4, 63], [after]);
  if (finished) {
    w.add([5, 100], 'claim', 'a1', { task: 't1' }, { ok: true, until: 130 * M, claimedAt: 100 * M });
    w.add([5, 100], 'complete', 'a1', { task: 't1' }, OK);
    w.board([5, 100], [row('done', null, 0, 'a1')]);
  }
  w.end([6, 101]);
}));
const tick = (w) => w.add([4, 63], 'tick', 'server', {}, OK);
test('C3: a late write after a takeover is reported when the board shows that it landed', () => {
  assert.deepEqual(lateWrite('release', row('blocked'), row('open')), ['C3']);
  assert.deepEqual(lateWrite('block', row('open'), row('blocked')), ['C3']);
  assert.deepEqual(lateWrite('block', row('open'), row('blocked'), tick), ['C3']);
  assert.deepEqual(lateWrite('setNotes', row('open'), row('open', null, 0, 'a0')), ['C3']);
});
test('C3: a late write after a takeover blames nobody when something else may have done it', () => {
  assert.deepEqual(lateWrite('release', row('claimed', 'a1', 61), row('open')), []);
  assert.deepEqual(lateWrite('release', row('blocked'), row('open'), tick), []);
  assert.deepEqual(lateWrite('block', row('open'), row('blocked'), (w) => w.add([4, 63], 'block', 'a2', { task: 't1' }, CUT)), []);
  const renews = (w) => w.add([4, 63], 'renew', 'a3', { deliveries: [] }, { ok: true, renewed: [] });
  for (const more of [undefined, tick, renews]) {
    assert.deepEqual(lateWrite('release', row('open'), row('open'), more), []);
    assert.deepEqual(lateWrite('block', row('blocked'), row('blocked'), more), []);
    // Nor when nobody ever finishes the task.
    assert.deepEqual(lateWrite('release', row('open'), row('open'), more, false), ['E3']);
    assert.deepEqual(lateWrite('block', row('blocked'), row('blocked'), more, false), ['E3']);
  }
});

/** The last board and the end, after calls that say themselves when they start. */
const showAndEnd = ({ add }, [step, minute], tasks) => {
  add([step, minute], 'board', 'person', {}, { ok: true, tasks }, { start: 100, end: 101 });
  add([step + 1, minute + 1], 'end', 'world', { quiet: true }, OK, { start: 102, end: 103 });
};

test('C4: a finish that got no answer did not land when the task was claimed after it', () => {
  /** a1 claims a0's task, whose maker finishes it in the same step as `finisher`. */
  const both = (finisher, start) => rules(write((w) => {
    w.add([0, 0], 'createTask', 'a0', { after: null, to: null }, { ok: true, task: 't1', held: [] });
    w.board([0, 0], [row('open')]);
    w.add([1, 1], 'complete', 'a1', { task: 't1' }, CUT, { start: 10.9, end: 11.5 });
    w.add([1, 1], 'claim', 'a1', { task: 't1' }, { ok: true, until: 31 * M, claimedAt: M }, { start: 11.8, end: 12.1 });
    w.add([1, 1], 'complete', 'a0', { task: 't1' }, OK, { start: 14.2, end: 15.1 });
    w.add([1, 1], 'complete', finisher, { task: 't1' }, OK, { start, end: start + 2.4 });
    w.add([1, 1], 'claim', 'a1', { task: 't1' }, { ok: true, until: 31 * M, claimedAt: M }, { start: 10.1, end: 16.3 });
    showAndEnd(w, [1, 1], [row('done', null, 0, finisher)]);
  }));
  assert.deepEqual(both('a1', 12.8), []);
  // Another agent finished it again, after the one that made it.
  assert.ok(both('a2', 15.2).includes('C4'));
});

test('D1: a note may take back a task that its agent claimed although it had to wait', () => {
  /** t1 waits for t0. a1 claims it all the same, and `who` releases it from `start` to `end`. */
  const takenBack = (who, start, end) => rules(write((w) => {
    w.add([0, 0], 'createTask', 'person', { after: null, to: null }, { ok: true, task: 't0', held: [] });
    w.add([0, 0], 'createTask', 'a0', { after: 't0', to: null }, { ok: true, task: 't1', held: [] });
    w.board([0, 0], [row('open', null, 0, null, 't0'), row('open')]);
    w.add([1, 1], 'release', who, { task: 't1' }, OK, { start, end });
    w.add([1, 1], 'claim', 'a1', { task: 't1', override: true }, { ok: true, until: 31 * M, claimedAt: M }, { start: 10, end: 12 });
    w.add([2, 2], 'note', 'a1', { task: 't1' }, { ok: true, held: true }, { start: 20, end: 21 });
    showAndEnd(w, [2, 2], [row('open', null, 0, null, 't0'), row('claimed', 'a1', 32)]);
  // Nobody finishes the two here, which E3 reports.
  })).filter((rule) => rule !== 'E3');
  for (const who of ['a0', 'a1']) {
    // The two overlapped, so the release may have come first and ended nothing.
    assert.deepEqual(takenBack(who, 9.5, 12.5), []);
    // It let go of the task after the claim, so the note is a new claim, and says nothing of the wait.
    assert.deepEqual(takenBack(who, 13, 14), ['D1']);
  }
});

test('C4: a release next to the finish put nothing back when the board shows the task done', () => {
  const later = (then) => rules(write((w) => {
    claimed(w);
    w.add([2, 1], 'release', 'a0', { task: 't1' }, OK, { start: 20, end: 23 });
    w.add([2, 1], 'claim', 'a0', { task: 't1' }, { ok: true, until: 31 * M, claimedAt: M }, { start: 20.1, end: 22 });
    w.add([2, 1], 'complete', 'a0', { task: 't1' }, OK, { start: 22.5, end: 24 });
    w.add([2, 1], 'board', 'person', {}, { ok: true, tasks: [row('done', null, 0, 'a0')] }, { start: 25, end: 26 });
    const notesBy = then ? 'a1' : 'a0';
    if (then) w.add([3, 60], then, 'a1', { task: 't1' }, then === 'claim' ? { ok: true, until: 90 * M, claimedAt: 60 * M } : OK, { start: 27, end: 28 });
    showAndEnd(w, [3, 60], [then === 'claim' ? row('claimed', 'a1', 90, 'a0') : row('done', null, 0, notesBy)]);
  }));
  assert.deepEqual(later(null), []);
  for (const then of ['setNotes', 'complete', 'claim']) assert.ok(later(then).includes('C4'), then);
});

test('D3: a release of a claim that had run out is no news, though a note then takes the task back', () => {
  const left = (told) => rules(write((w) => {
    claimed(w, 'a1');
    w.add([2, 33], 'release', 'a0', { task: 't1' }, OK, { start: 20, end: 23 });
    w.add([2, 33], 'note', 'a0', { task: 't1' }, { ok: true, held: true }, { start: 21, end: 22 });
    w.add([2, 33], 'board', 'person', {}, { ok: true, tasks: [row('claimed', 'a0', 63)] }, { start: 24, end: 25 });
    w.add([3, 35], 'poll', 'a1', {}, { ok: true, events: [] }, { start: 26, end: 27 });
    w.add([4, 36], 'complete', 'a0', { task: 't1' }, OK, { start: 28, end: 29 });
    w.add([5, 38], 'poll', 'a1', {}, { ok: true, events: told ? [event('e1', 'd1', { settled: [{ task: 't1', state: 'done' }] })] : [] }, { start: 30, end: 31 });
    if (told) w.add([5, 38], 'ack', 'a1', { event: 'e1', delivery: 'd1' }, OK, { start: 32, end: 33 });
    showAndEnd(w, [5, 38], [row('done', null, 0, 'a0')]);
  }));
  assert.deepEqual(left(true), []);
  assert.deepEqual(left(false), ['D3']);
});

test('C4: two finish at once, and the one that counted says it again before it puts the task back', () => {
  const again = (who) => rules(write((w) => {
    claimed(w, 'a1');
    w.add([2, 4], 'complete', 'a1', { task: 't1' }, OK, { start: 20, end: 22.5 });
    w.add([2, 4], 'complete', 'a0', { task: 't1' }, OK, { start: 20.1, end: 22.7 });
    w.add([2, 4], 'complete', who, { task: 't1' }, OK, { start: 22.8, end: 23 });
    w.add([2, 4], 'release', 'a0', { task: 't1' }, OK, { start: 23.2, end: 24 });
    w.add([2, 4], 'board', 'person', {}, { ok: true, tasks: [row('open', null, 0, 'a0')] }, { start: 25, end: 26 });
    w.add([3, 6], 'claim', 'a0', { task: 't1' }, { ok: true, until: 36 * M, claimedAt: 6 * M }, { start: 27, end: 28 });
    w.add([3, 6], 'complete', 'a0', { task: 't1' }, OK, { start: 29, end: 30 });
    showAndEnd(w, [3, 6], [row('done', null, 0, 'a0')]);
  }));
  assert.deepEqual(again('a0'), []);
  assert.ok(again('a2').includes('C4'));
});

/**
 * a0 writes m1 to a1 and it is held. A scheduled turn reads it and fails: it hands its
 * event back at minute 2, or stays silent. `then` is what a1 finds in the same event
 * and, after a person wrote, in a new one.
 */
const readAndFailed = ({
  silent = false, worked = false, same = [], later = [], writes = true, soon = false,
}) => rules(write((w) => {
  const m1 = [{ message: 'm1', from: 'a0' }];
  w.add([0, 0], 'post', 'a0', { to: 'a1', replyTo: null }, { ok: true, message: 'm1', reached: [], held: ['a1'], refused: [] });
  w.add([1, 1], 'schedule', 'server', { to: 'a1' }, OK);
  w.add([1, 1], 'poll', 'a1', {}, { ok: true, events: [event('e1', 'd1', { handoffs: m1 })] });
  if (worked) w.add([2, 2], 'ack', 'a1', { event: 'e1', delivery: 'd1' }, OK);
  else if (!silent) w.add([2, 2], 'handBack', 'a1', { deliveries: [{ event: 'e1', delivery: 'd1' }] }, { ok: true, returned: ['e1'] });
  if (soon) w.add([3, 3], 'poll', 'a1', {}, { ok: true, events: [event('e3', 'd3', { handoffs: m1 })] });
  if (soon) w.add([3, 3], 'ack', 'a1', { event: 'e3', delivery: 'd3' }, OK);
  if (!worked) {
    w.add([4, 13], 'poll', 'a1', {}, { ok: true, events: [event('e1', 'd2', { handoffs: same.map((n) => m1[n]) })] });
    w.add([4, 13], 'ack', 'a1', { event: 'e1', delivery: 'd2' }, OK);
  }
  if (writes) {
    w.add([5, 14], 'post', 'person', { to: 'a1', replyTo: null }, { ok: true, message: 'm2', reached: ['a1'], held: [], refused: [] });
    w.add([5, 14], 'poll', 'a1', {}, { ok: true, events: [event('e2', 'd4', { handoffs: [...later.map((n) => m1[n]), { message: 'm2', from: 'person' }] })] });
    w.add([5, 14], 'ack', 'a1', { event: 'e2', delivery: 'd4' }, OK);
  }
  w.board([6, 15], []);
  w.end([6, 15]);
}));
test('H1: held news that a failed turn had read still arrives, in the same event or in another', () => {
  for (const silent of [false, true]) {
    assert.deepEqual(readAndFailed({ silent, same: [0] }), []);
    assert.deepEqual(readAndFailed({ silent, later: [0] }), []);
    assert.deepEqual(readAndFailed({ silent }), ['H1']);
    // Nobody has written since, so it may still be held.
    assert.deepEqual(readAndFailed({ silent, writes: false }), []);
  }
});
test('H2: held news that a turn had read comes again only if that turn failed', () => {
  assert.deepEqual(readAndFailed({ worked: true }), []);
  assert.deepEqual(readAndFailed({ worked: true, later: [0] }), ['H2']);
  // Both events carry it, or the first turn may still be running.
  for (const silent of [false, true]) assert.deepEqual(readAndFailed({ silent, same: [0], later: [0] }), ['H2']);
  assert.deepEqual(readAndFailed({ silent: true, soon: true }), ['H2']);
  assert.deepEqual(readAndFailed({ soon: true }), []);
});

/**
 * A turn in e1 reads held news. While it runs, `acts` happens, and the news comes in e2,
 * which ends well. `timer` is what started the first turn: a schedule 'now', an 'older'
 * one, a 'reminder' of open work, or nothing. `turn` is what becomes of it:
 *   ends       it ends well after `acts`          before     it ended well before `acts`
 *   fails      e1 comes again without the news    keeps      e1 comes again with the news
 *   oneLook    e1 comes again with the news, in the same look as e2
 *   elsewhere  e1 comes again without the news, which e3 has, in the same look as e2
 *   failed     like keeps, but it had failed before `acts`
 *   twice      like keeps, but e3 had the news before it failed
 */
const sentAtOnce = (news, acts, first, { timer = 'now', turn = 'fails', names = timer === 'reminder' } = {}) => rules(write((w) => {
  const poll = (at, ...found) => w.add(at, 'poll', 'a1', {}, { ok: true, events: found });
  const ends = (at, id, delivery) => w.add(at, 'ack', 'a1', { event: id, delivery }, OK);
  const fails = (at) => w.add(at, 'handBack', 'a1', { deliveries: [{ event: 'e1', delivery: 'd1' }] }, { ok: true, returned: ['e1'] });
  const bare = news.newTasks && { newTasks: [] };
  first(w);
  if (names) w.add([3, 2], 'createTask', 'person', { after: null, to: 'a1' }, { ok: true, task: 't0', held: [] });
  if (timer) w.add([3, 3], ...(timer === 'reminder' ? ['tick', 'server', {}] : ['schedule', 'server', { to: 'a1' }]), OK);
  if (timer === 'older') {
    poll([3, 3], event('e0', 'd0'));
    ends([3, 3], 'e0', 'd0');
  }
  poll([3, 3], event('e1', 'd1', names ? { ...news, tasks: ['t0', ...(news.tasks || [])], newTasks: news.newTasks || [] } : news));
  if (turn === 'before') ends([3, 3], 'e1', 'd1');
  if (turn === 'failed') fails([3, 3]);
  acts?.(w);
  if (turn === 'ends') ends([4, 4], 'e1', 'd1');
  if (['oneLook', 'elsewhere'].includes(turn)) {
    fails([4, 4]);
    poll([4, 4], ...(turn === 'oneLook' ? [event('e1', 'd3', news)] : [event('e1', 'd3', bare), event('e3', 'd4', news)]), event('e2', 'd2', news));
    if (turn === 'elsewhere') ends([4, 4], 'e3', 'd4');
    ends([4, 4], 'e1', 'd3');
  } else poll([4, 4], event('e2', 'd2', news));
  ends([5, 5], 'e2', 'd2');
  if (turn === 'twice') {
    poll([5, 5], event('e3', 'd4', news));
    ends([5, 5], 'e3', 'd4');
  }
  if (['fails', 'keeps', 'failed', 'twice'].includes(turn)) {
    if (turn !== 'failed') fails([5, 5]);
    poll([6, 6], event('e1', 'd3', turn === 'fails' ? bare : news));
    ends([6, 6], 'e1', 'd3');
  }
  w.end([7, 7]);
}));
test('H2, D3: held news may go out at once when a person writes to anyone or makes a task', () => {
  const writes = (w) => {
    w.add([4, 4], 'post', 'person', { to: 'a0', replyTo: null }, { ok: true, message: 'm2', reached: ['a0'], held: [], refused: [] });
    w.add([4, 4], 'poll', 'a0', {}, { ok: true, events: [event('e9', 'd9', { handoffs: [{ message: 'm2', from: 'person' }] })] });
    w.add([4, 4], 'ack', 'a0', { event: 'e9', delivery: 'd9' }, OK);
  };
  const makes = (w) => w.add([4, 4], 'createTask', 'person', { after: null, to: null }, { ok: true, task: 't9', held: [] });
  const message = [{ handoffs: [{ message: 'm1', from: 'a0' }] }, (w) => {
    w.add([0, 0], 'post', 'a0', { to: 'a1', replyTo: null }, { ok: true, message: 'm1', reached: [], held: ['a1'], refused: [] });
    w.board([0, 0], []);
  }];
  const task = [{ tasks: ['t1'], newTasks: ['t1'] }, (w) => {
    w.add([0, 0], 'createTask', 'a0', { after: null, to: 'a1' }, { ok: true, task: 't1', held: ['a1'] });
    w.board([0, 0], [row('open')]);
  }];
  const done = [{ settled: [{ task: 't1', state: 'done' }] }, (w) => {
    claimed(w, 'a1');
    w.add([2, 1], 'complete', 'a0', { task: 't1' }, { ok: true, held: ['a1'] });
    w.board([2, 1], [row('done', null, 0, 'a0')]);
  }];
  for (const [rule, [news, first]] of [['H2', message], ['H2', task], ['D3', done]]) {
    for (const acts of [writes, makes]) {
      for (const timer of ['now', 'reminder']) {
        const says = (turn) => sentAtOnce(news, acts, first, { timer, turn }).includes(rule);
        for (const turn of ['fails', 'ends', 'keeps', 'oneLook', 'elsewhere']) assert.equal(says(turn), false, `${rule} ${acts.name} ${timer} ${turn}`);
        for (const turn of ['before', 'failed', 'twice']) assert.ok(says(turn), `${rule} ${acts.name} ${timer} ${turn}`);
      }
    }
    assert.ok(sentAtOnce(news, null, first).includes(rule), `${rule}, and nobody acted`);
    // Only a scheduled turn may read news that is still held.
    for (const timer of [null, 'older']) assert.ok(sentAtOnce(news, writes, first, { timer }).includes(rule), `${rule}, and the scheduled turn: ${timer}`);
    // A wake for a new task may name older ones too. No timer ran, so it reminds of nothing.
    if (news.newTasks) assert.ok(sentAtOnce(news, writes, first, { timer: null, names: true }).includes(rule));
  }
});

/**
 * A scheduled turn reads held news in e1, and a person writes while it runs. So does a
 * second one in e2, and then e3 has the news as well. The first turn ends well:
 *   before   before the second began      after   only after that
 *   unsure   before it, but the answer to its ack was cut off
 * In between, `copy` may have the news too, in e4: 'fails' is a turn that fails, and
 * 'cut' a look that was cut off, so nobody knows what it had. With 'fails late' and
 * 'cut late' the look for e2 had begun before that one, and ends after it. The first turn may also
 * come after such a look: 'cut first' is one after the news was made, 'cut long ago' one before.
 * With `resent` the create that made the task got no answer, and is sent again after that look.
 */
const toldAgain = (kind, ended, copy = null, resent = null) => rules(write((w) => {
  const task = kind === 'task';
  const news = task ? { tasks: ['t1'], newTasks: ['t1'] } : { handoffs: [{ message: 'm1', from: 'a0' }] };
  const poll = (at, ...found) => w.add(at, 'poll', 'a1', {}, { ok: true, events: found });
  const ends = (at, id, delivery, answer = OK) => w.add(at, 'ack', 'a1', { event: id, delivery }, answer);
  const reads = (at, id, delivery, during = null) => {
    w.add(at, 'schedule', 'server', { to: 'a1' }, OK);
    const look = poll(at, event(id, delivery, news));
    if (during) look.start = during.start - 0.5;
    w.add(at, 'post', 'person', { to: 'a0', replyTo: null }, { ok: true, message: `m-${id}`, reached: ['a0'], held: [], refused: [] });
    w.add(at, 'poll', 'a0', {}, { ok: true, events: [event(`${id}-a0`, 'd9', { handoffs: [{ message: `m-${id}`, from: 'person' }] })] });
    w.add(at, 'ack', 'a0', { event: `${id}-a0`, delivery: 'd9' }, OK);
  };
  if (copy === 'cut long ago') w.add([0, 0], 'poll', 'a1', {}, CUT);
  const create = (answer, request) => w.add([0, 0], 'createTask', 'a0', { after: null, to: 'a1', ...(resent === 'source' ? { source: 's', title: 'x' } : {}) }, answer, { request });
  if (resent) create(CUT, 7);
  if (resent) w.add([0, 0], 'poll', 'a1', {}, CUT);
  if (task) create({ ok: true, task: 't1', held: ['a1'] }, resent === 'source' ? 8 : 7);
  else w.add([0, 0], 'post', 'a0', { to: 'a1', replyTo: null }, { ok: true, message: 'm1', reached: [], held: ['a1'], refused: [] });
  w.board([0, 0], []);
  if (copy === 'cut first') w.add([1, 1], 'poll', 'a1', {}, CUT);
  reads([1, 1], 'e1', 'd1');
  if (ended !== 'after') ends([2, 2], 'e1', 'd1', ended === 'unsure' ? CUT : OK);
  const fails = copy?.startsWith('fails');
  let between = null;
  if (['cut', 'cut late'].includes(copy)) between = w.add([2, 2], 'poll', 'a1', {}, CUT);
  if (fails) {
    between = poll([2, 2], event('e4', 'd4', news));
    w.add([2, 2], 'handBack', 'a1', { deliveries: [{ event: 'e4', delivery: 'd4' }] }, { ok: true, returned: ['e4'] });
  }
  reads([3, 3], 'e2', 'd2', copy?.endsWith('late') ? between : null);
  if (ended === 'after') ends([4, 4], 'e1', 'd1');
  ends([4, 4], 'e2', 'd2');
  poll([5, 5], event('e3', 'd3', news), ...(fails ? [event('e4', 'd5', task ? { newTasks: [] } : {})] : []));
  ends([5, 5], 'e3', 'd3');
  if (fails) ends([5, 5], 'e4', 'd5');
  w.end([6, 6]);
}));
/**
 * a1 has two looks open at once. Both bring m1: the one for e1, and the one for e2, whose
 * answer comes last. `first` is the one that began first. e1 is handed back before or after
 * the look for e2 was over, or its turn worked.
 */
const twoLooks = (first, e1) => rules(write((w) => {
  const news = { handoffs: [{ message: 'm1', from: 'person' }] };
  const poll = (at, ...found) => w.add(at, 'poll', 'a1', {}, { ok: true, events: found });
  const ends = (at, id, delivery) => w.add(at, 'ack', 'a1', { event: id, delivery }, OK);
  const handBack = () => w.add([1, 1], 'handBack', 'a1', { deliveries: [{ event: 'e1', delivery: 'd1' }] }, { ok: true, returned: ['e1'] });
  w.add([0, 0], 'post', 'person', { to: 'a1', replyTo: null }, { ok: true, message: 'm1', reached: ['a1'], held: [], refused: [] });
  const look = poll([1, 1], event('e1', 'd1', news));
  if (e1 === 'back before') handBack();
  poll([1, 1], event('e2', 'd2', news)).start = look.start + (first === 'e1' ? 0.5 : -0.5);
  if (e1 === 'back after') handBack();
  if (e1 === 'worked') ends([2, 2], 'e1', 'd1');
  else {
    poll([2, 2], event('e1', 'd3', {}));
    ends([2, 2], 'e1', 'd3');
  }
  ends([3, 3], 'e2', 'd2');
  w.board([4, 4], []);
  w.end([4, 4]);
}));
test('H2: news may come in a look that was open when the turn that had it was handed back', () => {
  for (const first of ['e1', 'e2']) {
    assert.deepEqual(twoLooks(first, 'back before'), [], first);
    // Here both looks were answered before that, or nothing failed: it was sent twice.
    for (const e1 of ['back after', 'worked']) assert.deepEqual(twoLooks(first, e1), ['H2'], `${first} ${e1}`);
  }
});
test('H2: a turn that failed in between does not hide that two others worked', () => {
  /** e1 has the message in a long look. e2 has it too, and is handed back. Then e3 has it, or a copy does. */
  const three = (between) => rules(write((w) => {
    const news = { handoffs: [{ message: 'm1', from: 'person' }] };
    const poll = (at, ...found) => w.add(at, 'poll', 'a1', {}, { ok: true, events: found });
    const ends = (at, id, delivery) => w.add(at, 'ack', 'a1', { event: id, delivery }, OK);
    w.add([0, 0], 'post', 'person', { to: 'a1', replyTo: null }, { ok: true, message: 'm1', reached: ['a1'], held: [], refused: [] });
    const long = poll([1, 1], event('e1', 'd1', news));
    if (between) {
      poll([1, 1], event('e2', 'd2', news));
      w.add([1, 1], 'handBack', 'a1', { deliveries: [{ event: 'e2', delivery: 'd2' }] }, { ok: true, returned: ['e2'] });
    }
    long.end = ends([1, 1], 'e3', poll([1, 1], event('e3', 'd3', news)).answer.events[0].delivery).end + 0.5;
    ends([2, 2], 'e1', 'd1');
    if (between) {
      poll([3, 3], event('e2', 'd4', {}));
      ends([3, 3], 'e2', 'd4');
    }
    w.board([4, 4], []);
    w.end([4, 4]);
  }));
  assert.deepEqual(three(false), ['H2']);
  assert.deepEqual(three(true), ['H2']);
});
test('H2: news that a turn has told is held no longer, so a second scheduled turn may not send it out again', () => {
  for (const kind of ['message', 'task']) {
    assert.deepEqual(toldAgain(kind, 'before'), ['H2'], kind);
    // The first turn still ran, or may have. Whether the news is held then, nothing decides.
    for (const ended of ['after', 'unsure']) assert.deepEqual(toldAgain(kind, ended), [], `${kind} ${ended}`);
    // It was in a turn that failed, or may have been. So it may be held again.
    for (const copy of ['fails', 'fails late', 'cut', 'cut late', 'cut first']) assert.deepEqual(toldAgain(kind, 'before', copy), [], `${kind} ${copy}`);
    assert.deepEqual(toldAgain(kind, 'before', 'cut long ago'), ['H2'], kind);
  }
  // The first create may have made the task already, so the look may have had its news.
  for (const resent of ['request', 'source']) assert.deepEqual(toldAgain('task', 'before', null, resent), [], resent);
});
test('D3: a task that is put back twice is news twice, and the second time may be held', () => {
  const open = { settled: [{ task: 't1', state: 'open' }] };
  // It is put back once or `again`, and the first turn that tells it is an ordinary one or `scheduled`.
  const told = (again, scheduled) => rules(write((w) => {
    const turn = (at, id, news) => {
      w.add(at, 'poll', 'a0', {}, { ok: true, events: [event(id, `d-${id}`, news)] });
      return () => w.add(at, 'ack', 'a0', { event: id, delivery: `d-${id}` }, OK);
    };
    const givesBack = (step, who, held) => {
      w.add([step, step], 'claim', who, { task: 't1' }, { ok: true, until: (30 + step) * M, claimedAt: step * M });
      w.board([step, step], [row('claimed', who, 30 + step)]);
      w.add([step, step], 'release', who, { task: 't1' }, { ok: true, held });
      w.board([step, step], [row('open')]);
    };
    w.add([0, 0], 'createTask', 'a0', { after: null, to: null }, { ok: true, task: 't1', held: [] });
    w.board([0, 0], [row('open')]);
    givesBack(1, 'a1', []);
    const reads = (step, id, task) => {
      w.add([step, step], 'schedule', 'server', { to: 'a0' }, OK);
      const ends = turn([step, step], id, open);
      w.add([step, step], 'createTask', 'person', { after: null, to: null }, { ok: true, task, held: [] });
      ends();
    };
    if (scheduled) reads(2, 'e1', 't8');
    else turn([2, 2], 'e1', open)();
    if (again) givesBack(3, 'a2', ['a0']);
    reads(4, 'e2', 't9');
    turn([5, 5], 'e3', open)();
    w.board([6, 6], []);
    w.end([6, 6]);
  }));
  for (const scheduled of [false, true]) {
    assert.deepEqual(told(true, scheduled), [], `again, ${scheduled}`);
    assert.deepEqual(told(false, scheduled), ['D3'], `once, ${scheduled}`);
  }
});

test('H2 catches a server that takes news for held again each time a person writes', async () => {
  for (const [broken, wrong] of [[null, []], ['heldStays', ['H2']]]) {
    const server = createReference({ releases: true, broken });
    const history = [];
    let sequence = 0;
    const call = async (step, op, who, args = {}) => {
      const one = { step, time: step * M, server: 0, op, who, args, start: sequence += 1 };
      history.push(one);
      one.answer = await server.call(0, op, who, args);
      one.end = sequence += 1;
      return one.answer;
    };
    const look = async (step, who) => (await call(step, 'poll', who)).events;
    const end = async (step, who, turns) => { for (const { event: id, delivery } of turns) await call(step, 'ack', who, { event: id, delivery }); };
    await server.start({ seed: 1 });
    for (let n = 0; n < 4; n += 1) await call(0, 'post', 'a0', { to: 'a1', replyTo: null });
    await end(0, 'a1', await look(0, 'a1'));
    // The fifth message in five minutes is one too many.
    const { message, held } = await call(0, 'post', 'a0', { to: 'a1', replyTo: null });
    assert.deepEqual(held, ['a1']);
    // Twice a person writes to a0 while a scheduled turn of a1 runs.
    for (const step of [1, 2]) {
      await call(step, 'schedule', 'server', { to: 'a1' });
      const turns = await look(step, 'a1');
      await call(step, 'post', 'person', { to: 'a0', replyTo: null });
      await end(step, 'a1', turns);
    }
    await call(3, 'schedule', 'server', { to: 'a1' });
    for (const who of ['a0', 'a1']) await end(3, who, await look(3, who));
    await call(4, 'board', 'person');
    history.push({ step: 4, time: 4 * M, server: 0, op: 'end', who: 'world', args: { quiet: true }, answer: OK, start: sequence += 1, end: sequence += 1 });
    const carried = history.filter((one) => one.op === 'poll').flatMap((one) => one.answer.events).filter((one) => one.handoffs.some((handoff) => handoff.message === message));
    assert.equal(carried.length, broken ? 3 : 2);
    assert.deepEqual(rules(check(history, server.limits)), wrong);
  }
});

test('H2: the reference server may send held news out while the scheduled turn that read it runs', async () => {
  for (const options of [{}, { timerReads: 'returns' }]) {
    for (const ends of [true, false]) {
      const server = createReference({ releases: true, ...options });
      const history = [];
      let sequence = 0;
      const call = async (step, op, who, args = {}) => {
        const one = { step, time: step * M, server: 0, op, who, args, start: sequence += 1 };
        history.push(one);
        one.answer = await server.call(0, op, who, args);
        one.end = sequence += 1;
        return one.answer;
      };
      const all = async (step, who) => {
        for (const { event: id, delivery } of (await call(step, 'poll', who)).events) await call(step, 'ack', who, { event: id, delivery });
      };
      await server.start({ seed: 1 });
      for (let n = 0; n < 4; n += 1) await call(0, 'post', 'a0', { to: 'a1', replyTo: null });
      await all(0, 'a1');
      // The fifth message in five minutes is one too many.
      const { message, held } = await call(0, 'post', 'a0', { to: 'a1', replyTo: null });
      assert.deepEqual(held, ['a1']);
      await call(1, 'schedule', 'server', { to: 'a1' });
      const [{ event: id, delivery }] = (await call(1, 'poll', 'a1')).events;
      await call(2, 'post', 'person', { to: 'a0', replyTo: null });
      if (ends) await call(3, 'ack', 'a1', { event: id, delivery });
      await all(3, 'a1');
      if (!ends) await call(4, 'handBack', 'a1', { deliveries: [{ event: id, delivery }] });
      await all(5, 'a0');
      await all(5, 'a1');
      await call(6, 'board', 'person');
      history.push({ step: 6, time: 6 * M, server: 0, op: 'end', who: 'world', args: { quiet: true }, answer: OK, start: sequence += 1, end: sequence += 1 });
      const has = (one) => one.handoffs.some((handoff) => handoff.message === message);
      const carried = history.filter((one) => one.op === 'poll').flatMap((one) => one.answer.events).filter(has).map((one) => one.event);
      assert.equal(new Set(carried).size, 2, 'both events had it');
      assert.equal(carried.length, ends || options.timerReads ? 2 : 3);
      assert.deepEqual(check(history, server.limits), [], JSON.stringify([options, ends]));
    }
  }
});

test('H2: a look that was cut off may have taken what a timer started, so it comes later', () => {
  const news = { handoffs: [{ message: 'm1', from: 'a0' }] };
  /** What the schedule started is e0, if it isn't e1. */
  const looks = (w, at, found) => {
    w.add(at, 'poll', 'a1', {}, { ok: true, events: found ? [event('e0', 'd1')] : [] });
    if (found) w.add(at, 'ack', 'a1', { event: 'e0', delivery: 'd1' }, OK);
  };
  const late = (cut, back) => rules(write((w) => {
    w.add([0, 0], 'post', 'a0', { to: 'a1', replyTo: null }, { ok: true, message: 'm1', reached: [], held: ['a1'], refused: [] });
    w.add([1, 1], 'schedule', 'server', { to: 'a1' }, OK);
    if (cut) w.add([1, 1], 'poll', 'a1', {}, CUT);
    looks(w, [2, 2], !cut);
    // By then the server has taken back whatever the look that was cut off had taken.
    if (back) w.add([3, 12], 'tick', 'server', {}, OK);
    if (back) looks(w, [3, 12], true);
    w.add([3, 13], 'poll', 'a1', {}, { ok: true, events: [event('e1', 'd2', news)] });
    w.add([4, 14], 'post', 'person', { to: 'a1', replyTo: null }, { ok: true, message: 'm2', reached: ['a1'], held: [], refused: [] });
    w.add([4, 14], 'poll', 'a1', {}, { ok: true, events: [event('e2', 'd3', { handoffs: [...news.handoffs, { message: 'm2', from: 'person' }] })] });
    w.add([5, 15], 'ack', 'a1', { event: 'e1', delivery: 'd2' }, OK);
    w.add([5, 15], 'ack', 'a1', { event: 'e2', delivery: 'd3' }, OK);
    w.board([6, 16], []);
    w.end([6, 16]);
  }));
  assert.deepEqual(late(true), []);
  assert.deepEqual(late(false), ['H2']);
  assert.deepEqual(late(true, true), ['H2']);
});

test('D3: news of a task that a failed turn had read still arrives', () => {
  const settled = [{ task: 't1', state: 'done' }];
  const told = (same, later) => rules(write((w) => {
    claimed(w, 'a1');
    w.add([2, 1], 'complete', 'a0', { task: 't1' }, { ok: true, held: ['a1'] });
    w.board([2, 1], [row('done', null, 0, 'a0')]);
    w.add([3, 3], 'poll', 'a1', {}, { ok: true, events: [event('e1', 'd1', { settled })] });
    w.add([3, 3], 'handBack', 'a1', { deliveries: [{ event: 'e1', delivery: 'd1' }] }, { ok: true, returned: ['e1'] });
    w.add([4, 4], 'poll', 'a1', {}, { ok: true, events: [event('e1', 'd2', { settled: same ? settled : [] })] });
    w.add([4, 4], 'ack', 'a1', { event: 'e1', delivery: 'd2' }, OK);
    w.add([5, 5], 'post', 'person', { to: 'a1', replyTo: null }, { ok: true, message: 'm2', reached: ['a1'], held: [], refused: [] });
    w.add([5, 5], 'poll', 'a1', {}, { ok: true, events: [event('e2', 'd3', { handoffs: [{ message: 'm2', from: 'person' }], settled: later ? settled : [] })] });
    w.add([5, 5], 'ack', 'a1', { event: 'e2', delivery: 'd3' }, OK);
    w.end([6, 6]);
  }));
  assert.deepEqual(told(true, false), []);
  assert.deepEqual(told(false, true), []);
  assert.deepEqual(told(false, false), ['D3']);
  assert.deepEqual(told(true, true), ['D3']);
});

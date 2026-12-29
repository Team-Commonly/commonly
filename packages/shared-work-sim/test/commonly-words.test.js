/**
 * What Commonly's adapter tells the rules, in the rules' own words. Needs no
 * database: backend/__tests__/utils/sharedWorkWords.js loads nothing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { STATES, check, createReference, makePlan, simulate } = require('../src');
const {
  boardNewsIn, boardRow, newTasksIn, refusal, settledIn,
} = require('../../../backend/__tests__/utils/sharedWorkWords');

const nameOf = (id) => id && `a${id}`;
const clock = (date) => (date ? new Date(date).getTime() : 0);
const names = { nameOf, clock };
const claim = { claimedBy: '1', claimExpiresAt: new Date(1000) };

test('a task that was put back is open, and nobody holds it', () => {
  assert.deepEqual(boardRow({ taskId: 'TASK-1', status: 'pending', ...claim, notes: 'by a2' }, names), {
    task: 'TASK-1', state: 'open', holder: null, until: 0, notesBy: 'a2',
  });
});
test('only a claimed task has a holder', () => {
  assert.deepEqual(boardRow({ taskId: 'TASK-1', status: 'claimed', ...claim }, names), {
    task: 'TASK-1', state: 'claimed', holder: 'a1', until: 1000, notesBy: null,
  });
  for (const status of ['blocked', 'done']) {
    const { state, holder, until } = boardRow({ taskId: 'TASK-1', status, ...claim }, names);
    assert.deepEqual({ state, holder, until }, { state: status, holder: null, until: 0 });
  }
});
test('every state that a Commonly task can have is one the rules know', () => {
  const model = fs.readFileSync(path.join(__dirname, '../../../backend/models/Task.ts'), 'utf8');
  const [, list] = model.match(/\n {4}status: \{[^}]*?enum: \[([^\]]+)\]/);
  const words = [...list.matchAll(/'(\w+)'/g)].map((one) => one[1]);
  assert.ok(words.includes('claimed'));
  assert.deepEqual(words.map((status) => boardRow({ status }, names).state).sort(), [...STATES].sort());
});
test('a refusal names a holder only while the task is claimed', () => {
  const no = (body) => refusal({ status: 409, body }, nameOf);
  assert.deepEqual(no({ status: 'claimed', claimedBy: '1' }), { ok: false, reason: 'held', heldBy: 'a1' });
  assert.deepEqual(no({ status: 'pending', claimedBy: '1', error: 'Task already claimed' }), { ok: false, reason: '409 Task already claimed' });
  assert.equal(no({ status: 'done', code: 'task_settled' }).reason, 'done');
  assert.equal(no({ status: 'blocked', code: 'task_settled' }).reason, 'blocked');
  assert.equal(no({ error: 'Task changed concurrently; retry' }).reason, 'busy');
  assert.equal(no({ code: 'dependency_unfinished', status: 'pending', claimedBy: '1' }).reason, 'waiting');
});
test('news of a task uses the same words for its state', () => {
  const titles = new Map([['TASK-1', 'errand 1 of a0']]);
  const news = (state) => settledIn(`[TASK-1 (errand 1 of a0), which you made, is now ${state}.]`, titles);
  for (const [word, state] of [['pending', 'open'], ['blocked', 'blocked'], ['done', 'done']]) {
    assert.deepEqual(news(word), [{ task: 'TASK-1', state }]);
    assert.ok(STATES.includes(state));
  }
  // What it was before is no news of what it is now.
  assert.deepEqual(settledIn('[TASK-1 (errand 1 of a0), which you marked done, was put back to pending. Its history says: a1 updated: status → pending]', titles),
    [{ task: 'TASK-1', state: 'open' }]);
});

test('what was held for an agent comes as one text, with a line for each change', () => {
  const moved = (task, how) => `[The board moved in this pod — ${task} was ${how}: errand 1 of a0.]`;
  const held = (...lines) => `${lines[0]}\nYour rows:\n- TASK-9 errand 9 of a0\n${lines.slice(1).map((line) => `[On the task board] ${line}`).join('\n')}`;
  const text = held(moved('TASK-1', 'created'), moved('TASK-2', 'updated'), moved('TASK-3', 'created'));
  assert.deepEqual(newTasksIn(text), ['TASK-1', 'TASK-3']);
  assert.deepEqual(boardNewsIn(text), [moved('TASK-1', 'created'), moved('TASK-2', 'updated'), moved('TASK-3', 'created')]);
  // One that names only the last of several changes leaves open which tasks are new.
  assert.equal(newTasksIn(held(moved('TASK-1', 'created'), '[The board moved in this pod — 3 changes since your last wake, most recent: TASK-3 created.]')), undefined);
  assert.equal(newTasksIn('a message about TASK-1'), undefined);
  assert.deepEqual(newTasksIn(moved('TASK-2', 'updated')), []);
});

/** The correct server, whose board says what Commonly's would. */
const speaking = (translate) => () => {
  const adapter = createReference();
  const { call } = adapter;
  const last = new Map(); // a task that is put back keeps its last claim's fields
  adapter.call = async (server, op, who, args) => {
    const answer = await call(server, op, who, args);
    if (op !== 'board' || !answer.ok) return answer;
    return {
      ...answer,
      tasks: answer.tasks.map((row) => {
        if (row.state === 'claimed') last.set(row.task, { claimedBy: row.holder.slice(1), claimExpiresAt: new Date(row.until) });
        return translate({
          taskId: row.task, status: row.state === 'open' ? 'pending' : row.state, ...last.get(row.task), notes: row.notesBy && `by ${row.notesBy}`,
        });
      }),
    };
  };
  return adapter;
};
test("a correct server that speaks Commonly's words breaks no rule", async () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const plan = makePlan({ seed, agents: 2 + (seed % 4), steps: 120, restarts: seed % 3 > 0, agentTasks: seed % 4 > 0 });
    assert.deepEqual((await simulate(plan, speaking((row) => boardRow(row, names)))).broken, [], `seed ${seed}`);
  }
});
test('a board state that the rules do not know is an error, and no broken rule', async () => {
  const plan = makePlan({ seed: 1, agents: 3, steps: 60 });
  await assert.rejects(simulate(plan, speaking((row) => ({ ...boardRow(row, names), state: row.status }))),
    /the board says t\d+ is "pending", which is none of open, claimed, blocked, done/);
  const board = (state) => [{
    step: 0, time: 0, op: 'board', who: 'a0', args: {}, start: 1, end: 2, answer: { ok: true, tasks: [{ task: 't1', state }] },
  }];
  assert.throws(() => check(board(undefined), createReference().limits), /is "undefined"/);
  assert.deepEqual(check(board('open'), createReference().limits), []);
});

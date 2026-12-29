const { boardNewsIn, newTasksIn } = require('../utils/sharedWorkCommonlyAdapter');

describe('which tasks a text says are new, for the shared-work simulation', () => {
  const reminder = '[Your assigned work is still open]\n\n- TASK-013: errand 13 of a2';
  const memory = '[memory: 2 new system_exchange entries since your last cycle — call commonly_read_agent_memory if relevant.]';

  it('finds none in a reminder, also below a line about the memory', () => {
    expect(newTasksIn(reminder)).toEqual([]);
    expect(newTasksIn(`${memory}\n\n${reminder}`)).toEqual([]);
  });

  it('finds the task that was made, and none when it was only changed', () => {
    const moved = (what) => `${memory}\n\n[The board moved in this pod — TASK-002 was ${what}: errand.]\n- TASK-001 — [P2] errand`;
    expect(newTasksIn(moved('created'))).toEqual(['TASK-002']);
    expect(newTasksIn(moved('claimed'))).toEqual([]);
  });

  it('says nothing when the text covers several changes', () => {
    expect(newTasksIn('[The board moved in this pod — 3 changes since your last wake, most recent: TASK-002 created.]')).toBeUndefined();
  });

  it('reads the line about the board alone, which changes when another change joins', () => {
    const one = '[The board moved in this pod — TASK-002 was created: errand.]';
    expect([...boardNewsIn(`${memory}\n\n${one}\n- TASK-001 — [P2] errand`)]).toEqual([one]);
    expect([...boardNewsIn(reminder)]).toEqual([]);
  });
});

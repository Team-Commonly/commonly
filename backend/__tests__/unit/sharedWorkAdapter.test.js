const { boardNewsIn, createQueue, newTasksIn } = require('../utils/sharedWorkCommonlyAdapter');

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

  it('finds the task that was made also above an offer of other work', () => {
    const offer = '[The kernel found unclaimed work in this pod — 1 pending, unassigned:]\n\n- TASK-001 — [P2] errand';
    expect(newTasksIn(offer)).toEqual([]);
    expect(newTasksIn(`[The board moved in this pod — TASK-002 was created: errand.]\n\n${offer}`)).toEqual(['TASK-002']);
    expect(newTasksIn(`[The board moved in this pod — 3 changes since your last wake, most recent: TASK-002 created.]\n\n${offer}`)).toBeUndefined();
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

describe('the order of calls, for the shared-work simulation', () => {
  it('comes from the seed, also when a server waits a moment before it tries again', async () => {
    const queue = createQueue();
    const order = async (seed, waits) => {
      queue.seed(seed);
      const done = [];
      await Promise.all(waits.map((ms, call) => queue.as(0, async () => {
        await new Promise((resolve) => { setTimeout(resolve, ms); });
        done.push(call);
      })));
      return done.join('');
    };
    try {
      const orders = new Set();
      for (let seed = 1; seed <= 10; seed += 1) {
        // eslint-disable-next-line no-await-in-loop
        const first = await order(seed, [5, 20, 35]);
        // eslint-disable-next-line no-await-in-loop
        expect(await order(seed, [35, 20, 5])).toBe(first);
        orders.add(first);
      }
      expect(orders.size).toBeGreaterThan(1);
    } finally {
      queue.restore();
    }
  });

  describe('when a server restarts', () => {
    const UNKNOWN = { ok: false, unknown: true };
    let queue;
    beforeEach(() => {
      queue = createQueue();
      queue.seed(1);
    });
    afterEach(() => queue.restore());

    /** Work that gives up after a while, and otherwise never ends. */
    const limited = (name, rang, ms = 10000) => new Promise((_resolve, reject) => {
      setTimeout(() => {
        rang.push(name);
        reject(new Error('too late'));
      }, ms);
    });

    it('its time limits end at once, and those of the other one do not', async () => {
      const rang = [];
      const answer = queue.as(0, () => limited('first', rang));
      let set;
      const other = queue.as(1, () => new Promise((resolve) => { set = setTimeout(() => rang.push('other'), 10000); resolve('fine'); }));
      await queue.restart(0);
      expect(await answer).toEqual(UNKNOWN);
      expect(await other).toBe('fine');
      expect(rang).toEqual(['first']);
      clearTimeout(set);
    });

    it('a time limit that ended with it does not ring again when its time comes', async () => {
      const rang = [];
      const answer = queue.as(0, () => limited('first', rang, 200));
      await queue.restart(0);
      expect(await answer).toEqual(UNKNOWN);
      await new Promise((resolve) => { setTimeout(resolve, 400); });
      expect(rang).toEqual(['first']);
    });

    it('a limit that its work sets later ends at once too, unless it is cleared', async () => {
      const rang = [];
      // It waits behind the first, as decisions about one pod do in the server's memory.
      let first;
      const one = queue.as(0, () => { first = limited('first', rang); return first; });
      const two = queue.as(0, () => first.catch(() => {
        clearTimeout(setTimeout(() => rang.push('cleared'), 10000));
        return limited('second', rang);
      }));
      await queue.restart(0);
      expect(await Promise.all([one, two])).toEqual([UNKNOWN, UNKNOWN]);
      await queue.idle();
      expect(rang).toEqual(['first', 'second']);
    });

    it('a query that its work makes later is never run', async () => {
      const asked = [];
      // The other database answers after a short timer of its own, which takes no turn.
      const query = (name) => queue.ask(() => new Promise((resolve) => {
        asked.push(name);
        setTimeout(() => resolve(name), 1);
      }));
      expect(await queue.as(0, () => query('one'))).toBe('one');
      let goOn;
      const later = new Promise((resolve) => { goOn = resolve; });
      const cut = queue.as(0, () => later.then(() => query('two')));
      await queue.restart(0);
      goOn();
      expect(await cut).toEqual(UNKNOWN);
      expect(await queue.as(0, () => query('three'))).toBe('three');
      expect(asked).toEqual(['one', 'three']);
    });
  });
});

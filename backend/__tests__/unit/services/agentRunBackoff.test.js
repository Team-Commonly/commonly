/**
 * F853: when a hosted agent keeps failing. The decisions, driven tick by tick
 * with the history in memory. agentRunBackoff.test.js in service/ holds the
 * same decisions against real rows.
 */
const { createMemoryBackoff } = require('../../utils/runBackoffMemory');
const { BACKOFF, spreadOf } = require('../../../services/agentRunBackoff');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = 30 * DAY;

const setUp = (owners = {}) => {
  const mem = createMemoryBackoff({
    sharedCause: (cause) => cause === 'down',
    ownerOf: (agent) => owners[agent] || `owner-of-${agent}`,
  });
  mem.advance(START);
  const works = {};
  /** Every ten minutes: agents that are due and not held run; then the pass. Returns when each agent ran. */
  const live = async (agents, ms, { every = 10 * MINUTE, cause = 'other', service = 'm1' } = {}) => {
    const ran = Object.fromEntries(agents.map((agent) => [agent, []]));
    for (let past = 0; past < ms; past += every) {
      mem.advance(every);
      const held = await mem.waiting(agents);
      agents.filter((agent) => !held.has(agent)).forEach((agent) => {
        ran[agent].push(mem.now());
        mem.ran({ agent, ok: Boolean(works[agent] ?? works.all), cause, service });
      });
      await mem.pass();
    }
    return ran;
  };
  return { mem, works, live };
};
const says = (mem, to) => mem.said.filter((one) => one.to === to).map((one) => one.says);

describe('an agent that keeps failing on its own', () => {
  test('its waits grow to a day, and its owner hears once', async () => {
    const { mem, live } = setUp();
    const { a } = await live(['a'], 6 * DAY);
    const gaps = a.slice(1).map((at, i) => at - a[i]);
    expect(gaps.slice(0, 4)).toEqual(Array(4).fill(10 * MINUTE));
    expect(gaps.slice(4, 10).map((gap) => Math.round(gap / HOUR))).toEqual([1, 2, 4, 8, 16, 24]);
    expect(mem.said).toEqual([{ to: 'owner', owner: 'owner-of-a', agents: ['a'], says: 'failing' }]);
  });

  test('one good run puts its schedule back and tells the owner once', async () => {
    const { mem, works, live } = setUp();
    await live(['a'], 5 * HOUR);
    works.a = true;
    mem.ran({ agent: 'a', ok: true, scheduled: false });
    await mem.pass();
    const { a } = await live(['a'], 2 * HOUR);
    expect(a).toHaveLength(12);
    expect(says(mem, 'owner')).toEqual(['failing', 'working']);
  });

  test('failed answers to people do not push the next scheduled run away', async () => {
    const { mem, live } = setUp();
    await live(['a'], 50 * MINUTE);
    const fifth = mem.runs[4].at;
    for (let i = 0; i < 10; i += 1) {
      mem.advance(5 * MINUTE);
      mem.ran({ agent: 'a', ok: false, cause: 'other', scheduled: false });
    }
    expect(await mem.waiting(['a'])).toEqual(new Set(['a']));
    mem.advance(fifth + BACKOFF.waitsMs[0] - mem.now());
    expect(await mem.waiting(['a'])).toEqual(new Set());
    // Its next scheduled run fails too: the second wait, however many messages failed before it.
    mem.ran({ agent: 'a', ok: false, cause: 'other' });
    mem.advance(BACKOFF.waitsMs[1] - MINUTE);
    expect(await mem.waiting(['a'])).toEqual(new Set(['a']));
    mem.advance(MINUTE);
    expect(await mem.waiting(['a'])).toEqual(new Set());
  });

  test('one that fails and works in turn is never held and nobody is told', async () => {
    const { mem, works, live } = setUp();
    for (let i = 0; i < 30; i += 1) {
      works.a = i % 5 === 4;
      expect((await live(['a'], 10 * MINUTE)).a).toHaveLength(1);
    }
    expect(mem.said).toEqual([]);
  });

  test('one owner with several failing agents gets one notice that names them', async () => {
    const { mem, live } = setUp({ a: 'o', b: 'o', c: 'o' });
    await live(['a', 'b', 'c'], 2 * HOUR);
    expect(mem.said).toEqual([{ to: 'owner', owner: 'o', agents: ['a', 'b', 'c'], says: 'failing' }]);
  });
});

describe('a cause only the admins can mend', () => {
  const agents = ['a', 'b', 'c', 'd'];

  test('three agents within the hour are enough for the admins, and owners hear nothing yet', async () => {
    const { mem, live } = setUp();
    await live(agents, 10 * MINUTE, { cause: 'down' });
    expect(mem.said).toEqual([{ to: 'admins', cause: 'down', service: 'm1', says: 'failing' }]);
    await live(agents, 20 * HOUR, { cause: 'down' });
    expect(mem.said).toHaveLength(1);
  });

  test('two agents, or a cause the owner can mend, are no outage', async () => {
    const two = setUp();
    await two.live(['a', 'b'], 3 * HOUR, { cause: 'down' });
    expect(says(two.mem, 'admins')).toEqual([]);
    expect(says(two.mem, 'owner')).toEqual(['failing', 'failing']);
    const own = setUp();
    await own.live(agents, 3 * HOUR, { cause: 'owner_key_refused' });
    expect(says(own.mem, 'admins')).toEqual([]);
    expect(says(own.mem, 'owner')).toHaveLength(4);
  });

  test('a run that works in between means the service is up', async () => {
    const { mem } = setUp();
    for (const agent of ['a', 'b', 'c']) {
      mem.ran({ agent, ok: false, cause: 'down' });
      mem.ran({ agent: 'z', ok: true });
    }
    await mem.pass();
    expect(mem.said).toEqual([]);
  });

  test('owners hear once it has lasted a day', async () => {
    const { mem, live } = setUp();
    await live(agents, 23 * HOUR, { cause: 'down' });
    expect(says(mem, 'owner')).toEqual([]);
    await live(agents, 3 * HOUR, { cause: 'down' });
    expect(says(mem, 'owner')).toHaveLength(4);
  });

  test('after a pause the first two to fail again tell nobody early, before the third makes it an outage', async () => {
    const { mem, live } = setUp();
    await live(agents, 10 * HOUR, { cause: 'down' });
    mem.ran({ agent: 'z', ok: true });
    for (const agent of ['a', 'b', 'c']) {
      mem.advance(5 * MINUTE);
      mem.ran({ agent, ok: false, cause: 'down' });
      await mem.pass();
      expect(says(mem, 'owner')).toEqual([]);
    }
    expect(says(mem, 'admins')).toEqual(['failing', 'working', 'failing']);
  });

  test('a pause gives another day only to the owner of the agent it let work', async () => {
    const { mem, live } = setUp();
    const heard = () => mem.said.filter((one) => one.to === 'owner').flatMap((one) => one.agents).sort();
    await live(agents, 10 * HOUR, { cause: 'down' });
    mem.ran({ agent: 'z', ok: true });
    await live(agents, 10 * HOUR, { cause: 'down' });
    mem.ran({ agent: 'a', ok: true });
    await live(agents, 3 * HOUR, { cause: 'down' });
    expect(heard()).toEqual([]);
    await live(agents, 2 * HOUR, { cause: 'down' });
    expect(heard()).toEqual(['b', 'c', 'd']);
    await live(agents, 18 * HOUR, { cause: 'down' });
    expect(heard()).toEqual(['b', 'c', 'd']);
    await live(agents, 3 * HOUR, { cause: 'down' });
    expect(heard()).toEqual(['a', 'b', 'c', 'd']);
  });

  test('after days with nobody writing, all are back within about an hour, not all at once', async () => {
    const { mem, works, live } = setUp();
    const during = await live(agents, 3 * DAY, { cause: 'down' });
    const tries = Object.values(during).flat().filter((at) => at > START + DAY).sort((x, y) => x - y);
    expect(Math.max(...tries.slice(1).map((at, i) => at - tries[i]))).toBeLessThanOrEqual(HOUR);

    works.all = true;
    const back = mem.now();
    const after = await live(agents, 2 * HOUR + 10 * MINUTE, { every: MINUTE });
    const firsts = agents.map((agent) => after[agent][0] - back);
    expect(Math.max(...firsts)).toBeLessThanOrEqual(HOUR + BACKOFF.backMs);
    expect(new Set(firsts).size).toBe(agents.length);
    expect(says(mem, 'admins')).toEqual(['failing', 'working']);
    expect(says(mem, 'owner')).toEqual([...Array(4).fill('failing'), ...Array(4).fill('working')]);
  });

  test('an agent that is sent to try and never runs does not stop the others from trying', async () => {
    const { mem, live } = setUp();
    await live(agents, 5 * HOUR, { cause: 'down' });
    // `a` is due but stopped on the way each time, by a limit of its own.
    const tries = [];
    for (let past = 0; past < 8 * HOUR; past += 5 * MINUTE) {
      mem.advance(5 * MINUTE);
      const held = await mem.waiting(agents);
      agents.filter((agent) => agent !== 'a' && !held.has(agent)).forEach((agent) => {
        tries.push(mem.now());
        mem.ran({ agent, ok: false, cause: 'down' });
      });
    }
    expect(Math.max(...tries.slice(1).map((at, i) => at - tries[i]))).toBeLessThanOrEqual(HOUR);
  });

  test('an agent comes back at a place of its own, inside the hour', () => {
    const places = Array.from({ length: 50 }, (_, i) => spreadOf(`scout:${i}`));
    const sorted = [...places].sort((x, y) => x - y);
    const gaps = sorted.slice(1).map((at, i) => at - sorted[i]);
    expect(Math.min(...gaps)).toBeGreaterThan(10 * 1000);
    expect(Math.max(...places)).toBeLessThan(BACKOFF.backMs);
  });
});

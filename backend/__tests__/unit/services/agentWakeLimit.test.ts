// @ts-nocheck
/**
 * ADR-018 D6.6, rule by rule: how often agents may wake one another when no
 * person acts. Everything here is the pure part, so a whole night runs in
 * milliseconds; agentWakeLimit.realPg.test.js holds two servers to it.
 */
import {
  clearForPerson, decideRelease, decideWake, emptyPodWakes, finishRelease, openSenders, wakeLimits,
} from '../../../services/agentWakeLimit';
import type { HeldRow, PodWakes, WakeKind } from '../../../services/agentWakeLimit';

const MIN = 60_000;
const T0 = Date.parse('2026-12-28T00:00:00Z');
const at = (minutes: number) => new Date(T0 + minutes * MIN);
const limits = wakeLimits({});
const pairOf = (from: string, to: string) => `${from}>${to}`;

let nextId = 0;
const wake = (state: PodWakes, from: string, to: string, now: Date, kind: WakeKind = 'addressed', id = `w${nextId += 1}`) => (
  decideWake(state, {
    id, pair: pairOf(from, to), kind, now, limits,
  })
);
/** Applies wakes in turn and returns the state with each answer. */
const wakes = (state: PodWakes, list: Array<[string, string, number, WakeKind?]>) => list.reduce(
  (acc, [from, to, minute, kind]) => {
    const { state: next, held } = wake(acc.state, from, to, at(minute), kind);
    return { state: next, held: [...acc.held, held] };
  },
  { state, held: [] as Array<ReturnType<typeof decideWake>['held']> },
);

describe('the short limit', () => {
  it('lets one agent wake another four times in five minutes and holds the fifth', () => {
    const { held } = wakes(emptyPodWakes(), [
      ['a', 'b', 0], ['a', 'b', 0], ['a', 'b', 1], ['a', 'b', 1], ['a', 'b', 2], ['a', 'b', 2],
    ]);
    expect(held.slice(0, 4)).toEqual([null, null, null, null]);
    expect(held[4]).toMatchObject({ limit: 'pair', until: at(7), stopped: false });
    // The sixth waits with the fifth. It doesn't make the wait longer.
    expect(held[5]).toMatchObject({ limit: 'pair', until: at(7) });
  });

  it('counts each direction on its own', () => {
    const { held } = wakes(emptyPodWakes(), [
      ['a', 'b', 0], ['b', 'a', 0], ['a', 'b', 0], ['b', 'a', 0], ['a', 'b', 0], ['b', 'a', 0], ['a', 'b', 0], ['b', 'a', 0],
    ]);
    expect(held.every((answer) => answer === null)).toBe(true);
  });

  it('lets twelve through in one pod, whoever they are between', () => {
    const agents = ['a', 'b', 'c', 'd'];
    const list = agents.flatMap((from) => agents.filter((to) => to !== from).map((to) => [from, to, 0] as [string, string, number]));
    const { held } = wakes(emptyPodWakes(), [...list, ['a', 'b', 1], ['c', 'd', 1]]);
    expect(held.filter((answer) => answer === null)).toHaveLength(12);
    expect(held[12]).toMatchObject({ limit: 'pod', until: at(6) });
    expect(held[13]).toMatchObject({ limit: 'pod', until: at(6) });
  });

  it('makes room as the wakes leave the five minutes', () => {
    const first = wakes(emptyPodWakes(), [['a', 'b', 0], ['a', 'b', 1], ['a', 'b', 2], ['a', 'b', 3]]);
    expect(wake(first.state, 'a', 'b', at(5)).held).toBeNull();
  });

  it('counts one event once, however often it is tried', () => {
    const once = wake(emptyPodWakes(), 'a', 'b', at(0), 'addressed', 'same');
    const twice = wake(once.state, 'a', 'b', at(0), 'addressed', 'same');
    expect(twice.held).toBeNull();
    expect(twice.state.pod.recent).toHaveLength(1);
    expect(twice.state.pod.total).toBe(1);
  });
});

describe('waiting', () => {
  it("holds only the pair that went over: another pair in the pod still wakes", () => {
    const { state } = wakes(emptyPodWakes(), [['a', 'b', 0], ['a', 'b', 0], ['a', 'b', 0], ['a', 'b', 0], ['a', 'b', 0]]);
    expect(wake(state, 'c', 'd', at(1)).held).toBeNull();
    expect(wake(state, 'b', 'a', at(1)).held).toBeNull();
    expect(wake(state, 'a', 'c', at(1)).held).toBeNull();
  });

  it('holds everyone once the pod went over', () => {
    const list = ['b', 'c', 'd'].flatMap((to) => Array.from({ length: 4 }, () => ['a', to, 0] as [string, string, number]));
    const { state } = wakes(emptyPodWakes(), [...list, ['b', 'c', 0]]);
    expect(wake(state, 'c', 'd', at(4)).held).toMatchObject({ limit: 'pod', until: at(5) });
  });

  it('doubles each wait, five times, then stays held until a person acts', () => {
    let state = emptyPodWakes();
    let now = 0;
    const waited: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      let answer = null;
      while (!answer) {
        const next = wake(state, 'a', 'b', at(now));
        state = next.state;
        answer = next.held;
      }
      waited.push((answer.until!.getTime() - at(now).getTime()) / MIN);
      now = (answer.until!.getTime() - T0) / MIN;
    }
    expect(waited).toEqual([5, 10, 20, 40, 80]);

    let last = null;
    while (!last) {
      const next = wake(state, 'a', 'b', at(now));
      state = next.state;
      last = next.held;
    }
    expect(last).toMatchObject({ limit: 'pair', until: null, stopped: true });
    expect(state.lineDue).toBe(true);
    expect(wake(state, 'a', 'b', at(now + 24 * 60)).held).toMatchObject({ stopped: true });
  });

  it('owes the pod one line, however many pairs stop', () => {
    const stoppedPair = (key: string) => ({
      key, recent: [], total: 20, waits: 5, until: at(-1),
    });
    const start = { ...emptyPodWakes(), pairs: [stoppedPair('a>b'), stoppedPair('b>a')] };
    const first = wake(start, 'a', 'b', at(0));
    expect(first.state.lineDue).toBe(true);
    const told = { ...first.state, lineDue: false, told: true };
    const second = wake(told, 'b', 'a', at(1));
    expect(second.held).toMatchObject({ stopped: true });
    expect(second.state.lineDue).toBe(false);
  });
});

describe('the slow limit', () => {
  it('holds the 21st wake of a pair that never went over the short one', () => {
    let state = emptyPodWakes();
    for (let i = 0; i < 20; i += 1) {
      const next = wake(state, 'a', 'b', at(i * 6));
      expect(next.held).toBeNull();
      state = next.state;
    }
    expect(wake(state, 'a', 'b', at(120)).held).toMatchObject({ limit: 'pair', until: at(125) });
  });

  it('holds the 61st in the pod', () => {
    let state = emptyPodWakes();
    for (let i = 0; i < 60; i += 1) {
      const next = wake(state, `a${i % 6}`, `b${i % 6}`, at(i));
      expect(next.held).toBeNull();
      state = next.state;
    }
    expect(wake(state, 'x', 'y', at(60)).held).toMatchObject({ limit: 'pod' });
  });

  it('counts a held wake that went out', () => {
    let state = emptyPodWakes();
    for (let i = 0; i < 19; i += 1) state = wake(state, 'a', 'b', at(i * 6)).state;
    const sent = decideRelease(state, {
      target: 'b', rows: [{ id: 'r', pair: 'a>b', free: false }], now: at(114), limits,
    });
    expect(sent.go).toBeTruthy();
    expect(wake(sent.state, 'a', 'b', at(120)).held).toMatchObject({ limit: 'pair' });
  });
});

describe('the first wake for a task a person made', () => {
  it("counts in the five minutes and not in the slow limit", () => {
    let state = emptyPodWakes();
    for (let i = 0; i < 30; i += 1) {
      const next = wake(state, 'a', 'b', at(i * 2), 'free');
      expect(next.held).toBeNull();
      state = next.state;
    }
    expect(state.pod.total).toBe(0);
    expect(state.pairs[0].recent.length).toBeGreaterThan(0);
  });

  it('waits only for room, and that never grows', () => {
    const { state } = wakes(emptyPodWakes(), [
      ['a', 'b', 0, 'free'], ['a', 'b', 1, 'free'], ['a', 'b', 2, 'free'], ['a', 'b', 3, 'free'],
    ]);
    const fifth = wake(state, 'a', 'b', at(4), 'free');
    expect(fifth.held).toMatchObject({ limit: 'pair', until: at(5), stopped: false });
    expect(fifth.state.pairs[0]).toMatchObject({ waits: 0 });
    expect(wake(state, 'a', 'b', at(5), 'free').held).toBeNull();
  });

  it('goes out past a pair that has stopped, when there is room', () => {
    const state = {
      ...emptyPodWakes(),
      pairs: [{
        key: 'a>b', recent: [], total: 20, waits: 5, stopped: true,
      }],
    };
    expect(wake(state, 'a', 'b', at(0), 'free').held).toBeNull();
    expect(wake(state, 'a', 'b', at(0)).held).toMatchObject({ stopped: true });
  });
});

describe('an agent posting to nobody in particular', () => {
  it('counts, and never uses the last room or starts a wait', () => {
    let state = emptyPodWakes();
    let woken = 0;
    for (let i = 0; i < 12; i += 1) {
      const next = wake(state, 'a', `t${i}`, at(0), 'ambient');
      if (!next.held) woken += 1;
      state = next.state;
    }
    expect(woken).toBe(8);
    expect(state.pod).toMatchObject({ waits: 0, total: 8 });
    // The room it left is for the wakes that name someone.
    expect(wake(state, 'a', 'b', at(0)).held).toBeNull();
  });

  it('wakes nobody while the pod waits', () => {
    const list = ['b', 'c', 'd'].flatMap((to) => Array.from({ length: 4 }, () => ['a', to, 0] as [string, string, number]));
    const { state } = wakes(emptyPodWakes(), [...list, ['b', 'c', 0]]);
    expect(wake(state, 'c', 'd', at(4), 'ambient').held).toMatchObject({ limit: 'pod' });
  });
});

describe('sending what was held', () => {
  const overPair = () => wakes(emptyPodWakes(), [['a', 'b', 0], ['a', 'b', 0], ['a', 'b', 0], ['a', 'b', 0], ['a', 'b', 0]]).state;
  const row = (id: string, from = 'a', free = false): HeldRow => ({ id, pair: pairOf(from, 'b'), free });

  it('waits out the wait, then sends everything for that agent as one wake', () => {
    const state = overPair();
    const rows = [row('one'), row('two'), row('three', 'c')];
    const early = decideRelease(state, {
      target: 'b', rows, now: at(4), limits,
    });
    // The other sender isn't waiting, so what it sent doesn't wait either.
    expect(early.go).toMatchObject({ lead: 'three', ids: ['three'] });

    const due = decideRelease(state, {
      target: 'b', rows, now: at(5), limits,
    });
    expect(due.go).toMatchObject({ lead: 'one', ids: ['one', 'two', 'three'] });
    expect(due.state.pod.recent.map(({ id }) => id)).toEqual(['one']);
    expect(due.state.pairs.map(({ key, recent }) => [key, recent.length])).toEqual([['a>b', 1], ['c>b', 1]]);
  });

  it('is one wake however much is held', () => {
    const rows = Array.from({ length: 50 }, (_, i) => row(`held-${i}`));
    const { go, state } = decideRelease(overPair(), {
      target: 'b', rows, now: at(5), limits,
    });
    expect(go?.ids).toEqual(rows.map(({ id }) => id));
    expect(state.pod.recent).toHaveLength(1);
    expect(state.pairs.map(({ recent }) => recent.length)).toEqual([1]);
  });

  it('is one wake when two servers ask at once, and the second resumes a crashed first', () => {
    const rows = [row('one'), row('two')];
    const first = decideRelease(overPair(), {
      target: 'b', rows, now: at(5), limits,
    });
    const second = decideRelease(first.state, {
      target: 'b', rows, now: at(5), limits,
    });
    expect(second).toMatchObject({ go: null, busy: true });
    expect(second.state).toBe(first.state);

    const later = decideRelease(first.state, {
      target: 'b', rows: [...rows, row('three')], now: at(7), limits,
    });
    expect(later.go).toMatchObject({ lead: 'one', ids: ['one', 'two'] });
    expect(later.state.pod.recent).toHaveLength(1);

    // The first comes back, but the release is the second's now.
    expect(finishRelease(later.state, first.go)).toBe(later.state);
    expect(finishRelease(later.state, later.go).releases).toEqual([]);
  });

  it('keeps to four and twelve', () => {
    const full = wakes(emptyPodWakes(), [['a', 'b', 0], ['a', 'b', 1], ['a', 'b', 2], ['a', 'b', 3]]).state;
    expect(decideRelease(full, {
      target: 'b', rows: [row('one', 'a', true)], now: at(4), limits,
    }).go).toBeNull();
    expect(decideRelease(full, {
      target: 'b', rows: [row('one', 'a', true)], now: at(5), limits,
    }).go).toMatchObject({ lead: 'one' });
  });

  it('starts no wait of its own when there is no room', () => {
    const full = wakes(emptyPodWakes(), [['a', 'b', 0], ['a', 'b', 1], ['a', 'b', 2], ['a', 'b', 3]]).state;
    const { state } = decideRelease(full, {
      target: 'b', rows: [row('one')], now: at(4), limits,
    });
    expect(state).toBe(full);
  });
});

describe('whose held wakes are worth reading', () => {
  // Every row the limit would let out is read, and no row it wouldn't.
  const open = (state: PodWakes, minutes: number) => openSenders(state, { target: 'b', now: at(minutes), limits });
  const mayGo = (state: PodWakes, minutes: number, from: string, free = false) => decideRelease(state, {
    target: 'b', rows: [{ id: 'one', pair: pairOf(from, 'b'), free }], now: at(minutes), limits,
  }).go !== null;
  const full = wakes(emptyPodWakes(), [['a', 'b', 0], ['a', 'b', 0], ['a', 'b', 0], ['a', 'b', 0]]).state;
  const waits = wakes(full, [['a', 'b', 0]]).state;
  const podWaits = wakes(emptyPodWakes(), Array.from({ length: 13 }, (_, i) => [`s${i % 6}`, `t${i % 6}`, 0] as [string, string, number])).state;

  it('is nobody\'s while the pod has no room, or while one is on its way', () => {
    expect(open(podWaits, 1)).toBeNull();
    const { state } = decideRelease(waits, {
      target: 'b', rows: [{ id: 'one', pair: pairOf('c', 'b'), free: false }], now: at(1), limits,
    });
    expect(open(state, 1)).toBeNull();
  });

  it.each([
    ['a pair with no room', full, 1, { onlyFree: false, waiting: [], full: ['a'] }],
    ['a pair that waits', waits, 1, { onlyFree: false, waiting: ['a'], full: ['a'] }],
    ['a pair that has waited', waits, 5, { onlyFree: false, waiting: [], full: [] }],
    ['a pod that waits and has room again', { ...podWaits, pod: { ...podWaits.pod, recent: [] } }, 1, { onlyFree: true, waiting: [], full: [] }],
    ['nothing', emptyPodWakes(), 0, { onlyFree: false, waiting: [], full: [] }],
  ])('leaves out %s, as the release would', (_name, state, minutes, expected) => {
    expect(open(state, minutes)).toEqual(expected);
    for (const from of ['a', 'c']) {
      for (const free of [false, true]) {
        const read = !expected.full.includes(from) && (free || (!expected.onlyFree && !expected.waiting.includes(from)));
        expect([from, free, mayGo(state, minutes, from, free)]).toEqual([from, free, read]);
      }
    }
  });
});

describe('a private chat between two agents', () => {
  const exchange = (count: number, minutesApart: number, privateChat = true) => {
    let state = emptyPodWakes();
    const held = Array.from({ length: count }, (_, i) => {
      const next = decideWake(state, {
        id: `chat${nextId += 1}`,
        pair: i % 2 ? pairOf('b', 'a') : pairOf('a', 'b'),
        kind: 'addressed',
        now: at(i * minutesApart),
        limits,
        privateChat,
      });
      state = next.state;
      return next.held;
    });
    return { state, held };
  };

  it.each([1 / 3, 4])('holds the eighth message in half an hour, at %d minutes apart', (minutesApart) => {
    const { held } = exchange(8, minutesApart);
    expect(held.slice(0, 7)).toEqual(Array(7).fill(null));
    expect(held[7]).toMatchObject({ limit: 'pod', began: true });
    // An ordinary pod lets the same exchange go on.
    expect(exchange(8, minutesApart, false).held).toEqual(Array(8).fill(null));
  });

  it('is open again half an hour later', () => {
    expect(exchange(12, 5).held).toEqual(Array(12).fill(null));
  });

  it('starts over once a person has acted', () => {
    const { state } = exchange(8, 1);
    const cleared = clearForPerson(state);
    expect(decideWake(cleared, {
      id: 'after', pair: 'a>b', kind: 'addressed', now: at(9), limits, privateChat: true,
    }).held).toBeNull();
  });
});

describe('a person acting', () => {
  it('clears every count and wait in the pod, and keeps what is on its way', () => {
    const list = ['b', 'c', 'd'].flatMap((to) => Array.from({ length: 4 }, () => ['a', to, 0] as [string, string, number]));
    const { state } = wakes(emptyPodWakes(), [...list, ['a', 'b', 0], ['b', 'c', 0]]);
    const going = { target: 'b', lead: 'x', ids: ['x'], at: at(0) };
    expect(state.since).toEqual(at(0));
    const cleared = clearForPerson({ ...state, releases: [going], told: true, lineDue: true });
    expect(cleared).toEqual({ ...emptyPodWakes(), releases: [going] });
    expect(wake(cleared, 'a', 'b', at(1)).held).toBeNull();
    expect(wake(cleared, 'b', 'c', at(1)).held).toBeNull();
    expect(wakes(cleared, [['a', 'b', 1], ['a', 'c', 2]]).state.since).toEqual(at(1));
  });

  it('leaves a pod with nothing to clear as it is', () => {
    const state = emptyPodWakes();
    expect(clearForPerson(state)).toBe(state);
  });
});

/**
 * Agents that answer every wake with one more, run to the end: a turn takes
 * `turn` minutes, and the job that sends what is held looks once a minute.
 */
const runLoop = ({
  next, start, turn, minutes, kindOf = () => 'addressed',
}: {
  next: (who: string, count: number) => string | null;
  start: [string, string];
  turn: number;
  minutes: number;
  kindOf?: (count: number) => WakeKind;
}) => {
  let state = emptyPodWakes();
  let count = 0;
  const sent: Array<{ at: number; pair: string }> = [];
  const held: Array<{ id: string; from: string; to: string; free: boolean }> = [];
  const queue: Array<{ at: number; from: string; to: string }> = [{ at: 0, from: start[0], to: start[1] }];
  const land = (when: number, to: string, pairs: string[]) => {
    pairs.forEach((pair) => sent.push({ at: when, pair }));
    count += 1;
    const target = next(to, count);
    if (target) queue.push({ at: when + turn, from: to, to: target });
  };
  const releaseAt = (minute: number) => {
    [...new Set(held.map(({ to }) => to))].forEach((to) => {
      const rows = held.filter((entry) => entry.to === to);
      const out = decideRelease(state, {
        target: to,
        rows: rows.map(({ id, from, free }) => ({ id, pair: pairOf(from, to), free })),
        now: at(minute),
        limits,
      });
      state = out.state;
      if (!out.go) return;
      state = finishRelease(state, out.go);
      const gone = rows.filter(({ id }) => out.go!.ids.includes(id));
      gone.forEach((entry) => held.splice(held.indexOf(entry), 1));
      land(minute, to, [...new Set(gone.map(({ from }) => pairOf(from, to)))]);
    });
  };
  let lastJob = 0;
  while (queue.length || held.length) {
    queue.sort((x, y) => x.at - y.at);
    const upcoming = queue[0]?.at ?? Infinity;
    if (lastJob + 1 <= upcoming) {
      lastJob += 1;
      if (lastJob > minutes) break;
      releaseAt(lastJob);
    } else {
      const { at: when, from, to } = queue.shift()!;
      if (when > minutes) break;
      const id = `run${nextId += 1}`;
      const kind = kindOf(count);
      const answer = wake(state, from, to, at(when), kind, id);
      state = answer.state;
      if (answer.held) {
        held.push({
          id, from, to, free: kind === 'free',
        });
      } else land(when, to, [pairOf(from, to)]);
    }
  }
  const mostIn = (times: number[]) => Math.max(0, ...times.map((from) => times.filter((time) => time >= from && time < from + 5).length));
  const pairs = [...new Set(sent.map(({ pair }) => pair))];
  return {
    count,
    last: sent.length ? sent[sent.length - 1].at : 0,
    held,
    state,
    perPair: Math.max(...pairs.map((pair) => mostIn(sent.filter((entry) => entry.pair === pair).map((entry) => entry.at)))),
    perPod: mostIn(sent.map((entry) => entry.at)),
  };
};

describe('left alone for a night', () => {
  const night = 12 * 60;
  const other = (who: string) => (who === 'a' ? 'b' : 'a');

  // At most 20 wakes each way, then five waits (155 minutes) each way, and a turn after every wake.
  it.each([
    ['20-second turns', 1 / 3],
    ['25-second turns', 5 / 12],
    ['3-minute turns', 3],
    ['10-minute turns', 10],
  ])('two agents that always answer go quiet: %s', (_name, turn) => {
    const run = runLoop({
      next: other, start: ['a', 'b'], turn, minutes: night * 2,
    });
    expect(run.perPair).toBeLessThanOrEqual(4);
    expect(run.held).toHaveLength(1);
    expect(run.state.pairs.some((pair) => pair.stopped)).toBe(true);
    expect(run.state.lineDue).toBe(true);
    expect(run.last).toBeLessThanOrEqual(2 * (20 + 5) * (turn + 1) + 2 * 155);
  });

  it.each([3, 4, 6, 10])('a ring of %i goes quiet and never goes over twelve', (size) => {
    const run = runLoop({
      next: (who) => `r${(Number(who.slice(1)) + 1) % size}`, start: ['r0', 'r1'], turn: 1 / 3, minutes: night * 2,
    });
    expect(run.perPod).toBeLessThanOrEqual(12);
    expect(run.perPair).toBeLessThanOrEqual(4);
    expect(run.held).toHaveLength(1);
    expect(run.last).toBeLessThan(night);
  });

  it("finishes a chain of sixty of a person's tasks at 30 seconds each, with nobody there", () => {
    const run = runLoop({
      next: (who, count) => (count < 60 ? other(who) : null),
      start: ['a', 'b'],
      turn: 0.5,
      minutes: night,
      kindOf: () => 'free',
    });
    expect(run.count).toBe(60);
    expect(run.held).toHaveLength(0);
    expect(run.perPair).toBeLessThanOrEqual(4);
    // The wait never grows, so the chain takes about as long as four per five minutes each way.
    expect(run.last).toBeLessThan(50);
  });
});

describe('the numbers', () => {
  it('are the rule, unless the server is told otherwise', () => {
    expect(wakeLimits({})).toEqual({
      windowSeconds: 300,
      perPair: 4,
      perPod: 12,
      perPairSincePerson: 20,
      perPodSincePerson: 60,
      firstWaitSeconds: 300,
      waits: 5,
      privateChatWindowSeconds: 1800,
      perPrivateChat: 7,
    });
    expect(wakeLimits({ AGENT_WAKES_PER_PAIR: '2', AGENT_WAKES_PER_POD: '6' })).toMatchObject({ perPair: 2, perPod: 6 });
  });

  it.each(['0', '-3', 'many', '', '2.5'])('ignore a setting that would switch the limit off or make no sense: %s', (value) => {
    expect(wakeLimits({ AGENT_WAKES_PER_PAIR: value }).perPair).toBe(4);
  });
});

/**
 * Rule 13's limit on agents waking agents, for one pod, as a correct server may keep
 * it. The reference server asks it before one agent wakes another. `broken` names one
 * thing to do wrong.
 *
 * There are two counts, each for every pair and for the pod: in a short window
 * (`burst`), and since a person last acted (`slow`). What is over one of them is held.
 * A pair's count holds that pair, the pod's holds the pod. Each wait is longer than
 * the one before, and after the last one only a person ends it. What is held for one
 * agent goes out as one wake.
 *
 * `own` marks the first wake for a task that a person made. It isn't in the slow count,
 * and when the short one holds it, it goes as soon as there is room.
 *
 * These are correct too:
 *   stays    once a wait is over it looks at the slow count again, which only a person
 *            can clear. So what it holds waits on, through all the waits and then for a person
 *   both     what is over a pair's limit and the pod's starts a wait for each
 *   lateMs   what it holds goes out that much after the wait is over
 */
const POD = 'pod';
const LISTS = ['handoffs', 'finished', 'settled', 'tasks', 'newTasks'];

function createWakeLimit({
  limits, clock, send, gap, finished, broken = null, stays = false, both = false, lateMs = 0,
}) {
  const { burst, slow, waitsMs } = limits;
  let woke = []; // { pairs, to, kind, at, own }: the wakes since a person last acted
  let seen = null; // what a careless server counted a moment ago
  let held = []; // { from, to, news, own, by }: by is the list of waits it is held by
  const waits = new Map(); // a pair or the pod -> until when it waits
  const used = new Map(); // the same -> how many waits it has had
  let lines = 0;
  let lineSaid = false;

  /** A careless server counts what reaches an agent, whoever sent it, a person too. */
  const pairOf = ({ from, to }) => (broken === 'personHeld' ? to : `${from} ${to}`);
  const keysOf = (item) => [pairOf(item), POD];
  const kindOf = (news) => LISTS.find((list) => news[list]?.length);
  const counted = (key, item) => (seen || woke).filter((one) => (key === POD || one.pairs.includes(key))
    && !(broken === 'kindsApart' && one.kind !== kindOf(item.news)));
  const shortFull = (key, item) => broken !== (key === POD ? 'noPodLimit' : 'noPairLimit')
    && counted(key, item).filter((one) => one.at > clock() - burst.ms).length >= (key === POD ? burst.all : burst.pair);
  const slowFull = (key, item) => broken !== (key === POD ? 'noSlowPod' : 'noSlowPair')
    && counted(key, item).filter((one) => !one.own).length >= (key === POD ? slow.all : slow.pair);

  const startWait = (key) => {
    const n = used.get(key) || 0;
    used.set(key, n + 1);
    const last = broken !== 'neverStops' && n >= waitsMs.length;
    const wait = waitsMs[broken === 'sameWait' ? 0 : Math.min(n, waitsMs.length - 1)];
    waits.set(key, last ? Infinity : clock() + wait + lateMs);
    if (broken === 'lineEachWait' || (last && !lineSaid && broken !== 'noLine')) {
      lineSaid = true;
      lines += 1;
    }
  };

  /** What is still worth a wake: nobody has to start a task that is finished. */
  const stillTrue = (news) => {
    if (broken === 'sendsFinished') return news;
    const open = (id) => !finished(id);
    return {
      ...news,
      tasks: news.tasks?.filter(open),
      newTasks: news.newTasks?.filter(open),
      finished: news.finished?.filter((one) => open(one.task)),
    };
  };
  const sendOn = (items) => {
    const news = items.map((one) => stillTrue(one.news)).filter(kindOf);
    if (!news.length) return;
    woke.push({
      pairs: items.map(pairOf), to: items[0].to, kind: kindOf(news[0]), at: clock(), own: items.every((one) => one.own),
    });
    send(items[0].to, Object.fromEntries(LISTS.map((list) => [list, news.flatMap((one) => one[list] || [])])));
  };
  const sendHeld = (items) => {
    held = held.filter((one) => !items.includes(one));
    if (broken === 'eachAlone') items.forEach((one) => sendOn([one]));
    else sendOn(broken === 'lastOnly' ? items.slice(-1) : items);
  };
  const forEachAgent = (isReady, work) => {
    for (const to of new Set(held.map((one) => one.to))) {
      const items = held.filter((one) => one.to === to && isReady(one));
      if (items.length) work(items);
    }
  };

  /** Whether nothing holds it any more. If something else does by now, it waits for that. */
  const isReady = (item) => {
    const full = keysOf(item).filter((key) => shortFull(key, item) || (stays && !item.own && slowFull(key, item)));
    if (item.own || broken === 'roomOnly') return !full.length;
    if (item.by.some((key) => waits.has(key))) return false;
    const by = keysOf(item).filter((key) => waits.has(key));
    if (!by.length) full.forEach(startWait);
    item.by = by.length ? by : full;
    return !item.by.length;
  };

  return {
    /** One agent's news for another. True if it woke it now, false if it is held. */
    ask: (from, to, news, { own: isOwn = false } = {}) => {
      const own = isOwn && broken !== 'ownIsSlow';
      const item = {
        from, to, news, own: own && broken !== 'ownWaits', by: [],
      };
      const keys = keysOf(item);
      if (item.own) {
        if (keys.some((key) => shortFull(key, item))) {
          held.push(item);
          return false;
        }
      } else {
        if (broken === 'pairHoldsAll') item.by = [...waits.keys()];
        else if (broken !== 'overtakes') item.by = keys.filter((key) => waits.has(key));
        if (!item.by.length) {
          item.by = keys.filter((key) => shortFull(key, item) || (!own && slowFull(key, item))).slice(0, both ? 2 : 1);
          if (broken === 'podHoldsOne') item.by = item.by.map(() => keys[0]);
          item.by.filter((key) => !waits.has(key)).forEach(startWait);
        }
        if (item.by.length) {
          held.push(item);
          return false;
        }
      }
      sendOn([{ ...item, own }]);
      return true;
    },
    /** The server's periodic work: what has waited long enough goes out. */
    due: async () => {
      for (const [key, until] of [...waits]) if (until <= clock()) waits.delete(key);
      if (broken === 'neverSent') return;
      if (broken !== 'jobTwice') {
        forEachAgent(isReady, sendHeld);
        return;
      }
      const all = [];
      forEachAgent(isReady, (items) => all.push(items));
      await gap();
      all.forEach(sendHeld);
    },
    /** Every count and every wait in the pod starts over, and what was held goes out. */
    personActs: (target) => {
      if (broken === 'clearsNothing') return;
      const cleared = (to) => broken !== 'clearsTarget' || to === target;
      woke = woke.filter((one) => !cleared(one.to));
      for (const key of [...waits.keys()]) if (key === POD || cleared(key.split(' ').at(-1))) waits.delete(key);
      if (broken !== 'keepsWaits') used.clear();
      lineSaid = false;
      forEachAgent((one) => cleared(one.to), sendHeld);
    },
    /** All that is held for an agent, which reads it in a turn that something else started. */
    take: (to) => {
      const items = held.filter((one) => one.to === to);
      held = held.filter((one) => one.to !== to);
      return items.map((one) => stillTrue(one.news));
    },
    holdsTask: (id) => held.some((one) => one.news.tasks?.includes(id)),
    lines: () => lines,
    count: () => [...woke],
    use: (list) => { seen = list; },
    forget: () => { held = []; },
  };
}

module.exports = { createWakeLimit };

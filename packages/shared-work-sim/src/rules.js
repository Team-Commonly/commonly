/**
 * The rules of shared work, checked against a history of calls and answers.
 * RULES.md says each one in words; the ids match.
 *
 * Nothing here reads a server's storage. A server is judged by what it answered,
 * even when the network lost the answer, because it still made the promise.
 *
 * `limits` are the server's own numbers:
 *   leaseMs        how long a claim lasts without a renewal
 *   claimCapMs     how long after the claim renewals alone can keep it
 *   redeliverMs    how long a silent delivery is left alone before it may come back
 *   maxDeliveries  after this many deliveries without an ack, giving up is allowed;
 *                  null when the server never gives up
 *   maxAnswers     the most turns in a row that agents answering each other can cause, or null
 *   burst          { pair, all, ms }: the most times in that long that one agent's
 *                  hand-offs may wake another, and that all of them together may
 *                  wake anyone, since a person last wrote; or null
 *   handoffsKept   true when a hand-off is never refused for being one too many
 *   makerMayOverride  true when the agent that made a task may release, block or
 *                  rewrite it while another holds it. It may always finish it.
 *
 * What a server may ask to be forgiven. Each is off unless its adapter names it,
 * so that the rule fires:
 *   burstMayRace            posts sent at the same moment may all get past `burst`
 *   maxFinished             an event names at most this many tasks that can start, and
 *                           the rest are never told
 *   restartMayLoseWake      a restart right after a finish may lose the news of it
 *   startNewsMayWait        the news that a task can start may be kept back like a hand-off.
 *                           The answer to the finish says so, and one that got lost can't
 *   mayGiveUpUnheard        giving up after maxDeliveries is fine even if the agent
 *                           never got one of them
 *   mayFinishAfterTakeover  an agent that lost a task to another may still finish it
 *                           once that other one has let go
 *
 * A late write is one from an agent that lost the task: somebody else has claimed
 * it, or finished or blocked it, since. Finishing a task whose own claim ran out
 * while nobody took it isn't one.
 */
/** Every promise a run judges; RULES.md says each in words. */
const RULES = ['C1', 'C2', 'C3', 'C4', 'D1', 'D2', 'D3', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'E1', 'E2', 'E3', 'S1'];

/** The states a task can have on the board. An adapter has to translate its server's own words. */
const STATES = ['open', 'claimed', 'blocked', 'done'];
const STATE_AFTER = { complete: 'done', block: 'blocked', release: 'open' };
const overlapping = (a, b) => a.start < b.end && b.start < a.end;

/** What the boards just before and just after a call to a task say, and what else touched it between them. */
function around(call, boards, calls) {
  const from = boards.findLast((board) => board.end < call.start);
  const to = boards.find((board) => board.start > call.end);
  const row = (board) => board?.answer.tasks.find((one) => one.task === call.args.task);
  const others = !from || !to ? [] : calls.filter((one) => one !== call && one.end > from.end && one.start < to.start
    && (['tick', 'renew', 'restartServer'].includes(one.op) || (one.args.task === call.args.task
      && (one.answer.ok || one.answer.unknown || one.answer.reason === 'error'))));
  return { before: row(from), after: row(to), others };
}

/**
 * What a "yes" to a write is worth, where the boards before and after it can tell
 * because nothing else happened to the task between them. 'empty' when the board
 * doesn't show what was asked for, 'no' when it was so already and nothing changed.
 * A request that was carried out before may be answered with that first "yes".
 */
function worth(call, boards, calls) {
  const wanted = { complete: 'done', release: 'open', block: 'blocked', setNotes: null }[call.op];
  if (wanted === undefined) return 'yes';
  const { before, after, others } = around(call, boards, calls);
  if (!before || !after || others.length) return 'yes';
  // A claim that has run out leaves the task as free as a release does.
  const isSo = (one, time) => (call.op === 'setNotes' ? one.notesBy === call.who
    : one.state === wanted || (call.op === 'release' && one.state === 'claimed' && one.until <= time));
  if (!isSo(after, call.time)) {
    return calls.some((one) => one !== call && call.request && one.request === call.request && one.start < call.start
      && (one.answer.ok || one.answer.unknown)) ? 'no' : 'empty';
  }
  return ['release', 'block'].includes(call.op) && isSo(before, call.time) && before.state === after.state ? 'no' : 'yes';
}

/**
 * What became of a call: 'yes', 'no', 'maybe', or 'empty' for a "yes" that the board
 * shows was not carried out. A call that a restart cut off has
 * no answer, and it may have been carried out. The boards before and after its step
 * settle that only when nothing else in the step could have made, or undone, the
 * change. Otherwise it stays 'maybe', and nothing is blamed that is right in one of
 * the two readings.
 */
function outcomeOf(call, boards, calls) {
  if (!call.answer.unknown) return call.answer.ok ? worth(call, boards, calls) : 'no';
  const rowOf = (board) => board?.answer.tasks?.find((one) => one.task === call.args.task);
  const shows = {
    complete: (row) => row.state === 'done',
    claim: (row) => row.state === 'claimed' && row.holder === call.who && row.until > call.time,
    block: (row) => row.state === 'blocked',
    release: (row) => row.state === 'open',
    setNotes: (row) => row.notesBy === call.who,
  }[call.op];
  const after = rowOf(boards.find((board) => board.start > call.end));
  if (!shows || !after) return 'maybe';
  const others = calls.filter((one) => one !== call && one.step === call.step && (one.op === 'tick'
    || (one.args.task === call.args.task && (one.answer.ok || one.answer.unknown))));
  const by = (...ops) => others.some((one) => ops.includes(one.op));
  const before = rowOf(boards.findLast((board) => board.end < call.start));
  // The notes on a finished task can be its result, kept apart. When it is put back,
  // the older notes show again, and don't tell whether this call wrote anything.
  if (call.op === 'setNotes' && before?.state === 'done' && after.state !== 'done') return 'maybe';
  if (shows(after)) {
    // A task whose claim ran out is open again without anyone's release.
    if (call.op === 'release' && before?.state === 'claimed' && before.until <= call.time) return 'maybe';
    const another = {
      complete: ['complete'], claim: ['claim', 'note'], block: ['block'], release: ['release', 'tick'], setNotes: ['setNotes', 'complete'],
    }[call.op];
    return (before && shows(before)) || by(...another) ? 'maybe' : 'yes';
  }
  const undoes = {
    complete: ['claim', 'release', 'block'],
    claim: ['complete', 'release', 'block', 'claim'],
    block: ['claim', 'complete', 'release'],
    release: ['claim', 'complete', 'block'],
    setNotes: ['setNotes', 'complete'],
  }[call.op];
  return by(...undoes) ? 'maybe' : 'no';
}

function check(history, limits) {
  const broken = [];
  // `kind` names an exact shape, so that an adapter can count it apart.
  // `wakes` says what a report counted, for the person who checks it.
  const fail = (rule, call, text, kind, wakes) => broken.push({
    rule, step: call.step, text, ...(kind ? { kind } : {}), ...(wakes ? { wakes } : {}),
  });
  const calls = [...history].sort((a, b) => a.end - b.end);
  const of = (op) => calls.filter((call) => call.op === op);
  // A word that no rule knows would be judged as a state that nobody asked for.
  for (const { answer } of of('board')) {
    const row = answer.ok && answer.tasks.find((one) => !STATES.includes(one.state));
    if (row) throw new Error(`the board says ${row.task} is "${row.state}", which is none of ${STATES.join(', ')}: the adapter has to translate it`);
  }
  // What the board shows once a step is over. An agent may look in the middle of one.
  const boards = of('board').filter((call) => call.who === 'person' && call.answer.ok);
  const outcome = new Map(calls.map((call) => [call, outcomeOf(call, boards, calls)]));
  for (const [call, what] of outcome) {
    if (what !== 'empty') continue;
    outcome.set(call, 'no');
    const { state, holder } = boards.find((board) => board.start > call.end).answer.tasks.find((one) => one.task === call.args.task);
    fail('S1', call, `${call.who} got a yes to ${call.op} ${call.args.task}, but it was not carried out: the board says ${state} by ${holder}`);
  }
  /** It was carried out, whichever way a cut answer is read. */
  const did = { get: (call) => outcome.get(call) === 'yes' };
  const maybe = (call) => outcome.get(call) === 'maybe';

  for (const call of calls) {
    if (call.answer.reason === 'error') fail('S1', call, `the server failed on ${call.op} by ${call.who}: ${call.answer.detail}`);
  }

  const tasks = new Map();
  for (const call of of('createTask')) {
    // The same create sent again may get the first task.
    if (call.answer.ok && !tasks.has(call.answer.task)) tasks.set(call.answer.task, {
      id: call.answer.task, ...call.args, made: call, maker: call.who, ends: [], mayEnd: [], claims: [], holders: [], changes: [],
    });
  }
  for (const call of calls) {
    const task = tasks.get(call.args.task);
    if (!task || outcome.get(call) === 'no') continue;
    // `ends` surely happened. `mayEnd` and `claims` hold those that may have, too.
    if (['complete', 'release', 'block'].includes(call.op)) {
      if (did.get(call)) task.ends.push(call);
      task.mayEnd.push(call);
    }
    if (call.op === 'claim') task.claims.push(call);
  }
  // The first finish to be answered needn't be the first that landed: another may have
  // been under way, or have got no answer at all. The first board that shows the task
  // done has the notes of the one that did land, since the last board without it.
  for (const task of tasks.values()) {
    const finishes = task.mayEnd.filter((call) => call.op === 'complete');
    const first = finishes.find((call) => did.get(call));
    task.finish = first;
    // Put back so soon that no board shows whose finish it was.
    const next = first && boards.find((board) => board.start > first.end);
    task.unclear = Boolean(next) && next.answer.tasks.find((one) => one.task === task.id).state !== 'done';
    const shown = first && boards.find((board) => board.answer.tasks.some((one) => one.task === task.id && one.state === 'done'));
    if (!shown) continue;
    const since = boards.findLast((board) => board.end < shown.start)?.start;
    // One that got no answer didn't land if a claim was given after it.
    const landed = finishes.filter((call) => call.end < shown.start && !(call.end < since) && call.start < first.end
      && !(maybe(call) && task.claims.some((claim) => did.get(claim) && claim.start > call.end && claim.end < shown.start)));
    const by = shown.answer.tasks.find((one) => one.task === task.id).notesBy;
    if (first.end < shown.start && (first.who === by || !landed.includes(first))) continue;
    task.finish = landed.find((call) => call.who === by) || first;
    task.unclear = landed.length > 1 && task.finish.who !== by;
    // Another may have finished it, and this agent have written the notes.
    task.surely = task.finish !== first && landed.every((call) => call.who === by);
  }
  const finishing = (task) => task.finish;
  const mayFinish = (task) => task.mayEnd.filter((call) => call.op === 'complete').sort((a, b) => a.start - b.start)[0];

  // ---- What the inbox handed over, delivery by delivery (H rules).
  const events = new Map();
  const deliveriesOf = (event) => events.get(event)?.deliveries || [];
  const cutPolls = of('poll').filter((call) => call.answer.unknown);
  /**
   * Whether an agent may have had this event before `end`. Only then can renewing the
   * event keep what it claimed by then. A look that was cut off may have given it any event.
   */
  const mayHaveHad = (who, event, end) => deliveriesOf(event).some((one) => one.call.start < end)
    || cutPolls.some((one) => one.who === who && one.start < end);
  const handedBack = (event, delivery, before) => of('handBack').some((call) => call.start < before.end
    && call.args.deliveries.some((one) => one.event === event && one.delivery === delivery)
    && (call.answer.unknown || call.answer.returned?.includes(event)));
  const acks = new Map();
  for (const call of of('ack')) {
    if (outcome.get(call) !== 'no') acks.set(call.args.event, [...(acks.get(call.args.event) || []), call]);
  }
  const renewals = of('renew').filter((call) => call.answer.ok);
  const lastSign = (delivery, before) => renewals
    .filter((call) => call.end < before.start && call.answer.renewed.includes(delivery.event)
      && call.args.deliveries.some((one) => one.delivery === delivery.id))
    .reduce((latest, call) => Math.max(latest, call.time), delivery.time);

  // A message that is in none of the answers comes from a post that was cut off.
  const sent = new Set(of('post').map((call) => call.answer.message));
  for (const call of of('poll')) {
    for (const item of call.answer.events || []) {
      const event = events.get(item.event) || {
        id: item.event, to: call.who, handoffs: [], finished: [], settled: [], heardOf: [], strangers: [], tasks: [], newTasks: [], deliveries: [],
      };
      events.set(item.event, event);
      event.heard = event.heard || call.heard !== false;
      const previous = event.deliveries.at(-1);
      if (event.to !== call.who) fail('H1', call, `${item.event} was for ${event.to} but ${call.who} got it`);
      const acked = (acks.get(item.event) || []).find((ack) => ack.answer.ok && ack.end < call.start);
      if (acked) fail('H3', call, `${call.who} got ${item.event} again after acking it at step ${acked.step}`);
      else if (previous && call.time - lastSign(previous, call) < limits.redeliverMs && !handedBack(event.id, previous.id, call)) {
        fail('H3', call, `${call.who} got ${item.event} twice while the first delivery was still in hand`);
      }
      // The turn that it first went to may still close it, and never saw what joined since.
      if (previous?.call.end < call.start) {
        const told = (kind, one) => (kind === 'finished' ? `that ${one.task} can start` : `that ${one.task} is ${one.state}`);
        const more = [
          ...item.handoffs.filter((one) => !event.handoffs.includes(one.message)).map((one) => one.message),
          ...item.finished.filter((one) => !event.finished.some((old) => old.task === one.task && old.after === one.after)).map((one) => told('finished', one)),
          ...(item.settled || []).filter((one) => !event.settled.some((old) => old.task === one.task && old.state === one.state)).map((one) => told('settled', one)),
          ...(item.newTasks || []).filter((id) => !event.newTasks.includes(id)).map((id) => `the new task ${id}`),
          ...(item.news || []).filter((one) => !event.news.includes(one)),
        ];
        const messages = item.handoffs.some((one) => more.includes(one.message));
        if (more.length) {
          fail('H6', call, `${item.event} was handed to ${call.who} before, and now also holds ${more.join(', ')}`, messages ? undefined : 'task-news-in-an-old-event');
        }
      }
      event.news = [...(event.news || []), ...(item.news || [])];
      if (item.newTasks) event.made = [...new Set([...(event.made || []), ...item.newTasks])];
      // Its text says that it is about old tasks: a reminder, or news of a claim.
      if (!previous) event.reminds = item.newTasks?.length === 0 && item.tasks.some((id) => !(item.settled || []).some((one) => one.task === id));
      event.deliveries.push({ event: item.event, id: item.delivery, time: call.time, call, item });
      event.handoffs = [...new Set([...event.handoffs, ...item.handoffs.map((one) => one.message)])];
      // It can gather more news while it waits to come again, or lose what is no longer true.
      const known = (one) => event.finished.some((old) => old.task === one.task && old.after === one.after);
      event.finished.push(...item.finished.filter((one) => !known(one)).map((one) => ({ ...one, call })));
      event.settled.push(...(item.settled || [])
        .filter((one) => !event.settled.some((old) => old.task === one.task && old.state === one.state))
        .map((one) => ({ ...one, call })));
      // The same news can come again in a later delivery, because it happened again.
      event.heardOf.push(...(item.settled || []).map((one) => ({ ...one, call })));
      event.strangers.push(...item.handoffs.filter((one) => !sent.has(one.message)));
      event.newTasks.push(...(item.newTasks || item.tasks || []).filter((id) => !event.newTasks.includes(id)));
      event.tasks.push(...(item.tasks || []).filter((id) => !event.tasks.includes(id)));
    }
  }
  // ---- News that a turn read before it failed. It comes again in the same event, or
  // the server puts it back and hands it over in another one. `has` finds it in a delivery.
  const failedBefore = (delivery, call) => handedBack(delivery.event, delivery.id, call)
    || call.time - lastSign(delivery, call) >= limits.redeliverMs;
  const carrying = (event, has) => event.deliveries.filter((one) => has(one.item));
  const mayHaveRead = (event, has) => (acks.get(event.id) || []).some((ack) => carrying(event, has).some((one) => one.id === ack.args.delivery));
  /**
   * Whether a look surely had what a timer started for `who`, so that `call` found
   * something else. A look that was cut off may have taken it, and then it comes again
   * once the server has taken that event back.
   */
  const looked = (who, timer, call) => of('poll').some((one) => one.who === who && one.answer.ok && one.start > timer.end && one.end < call.start
    && !cutPolls.some((cut) => cut.who === who && cut.end > timer.start && cut.start < one.end
      && !of('tick').some((tick) => tick.answer.ok && tick.time - cut.time > limits.redeliverMs && tick.end < one.start)));
  const byPerson = calls.filter((call) => call.who === 'person' && ['post', 'createTask'].includes(call.op));
  /** Whether a delivery may have started a scheduled turn, or one that reminds of open work. */
  const timed = (delivery) => {
    const { to, reminds, deliveries: [{ call, item }] } = events.get(delivery.event);
    const isNews = (id) => !item.newTasks || item.newTasks.includes(id) || (item.settled || []).some((one) => one.task === id);
    const namesOld = (item.tasks || []).some((id) => !isNews(id));
    return reminds || calls.some((one) => (one.op === 'tick' ? namesOld : one.op === 'schedule' && one.args.to === to)
      && one.start < call.end && !looked(to, one, call));
  };
  const workedOn = (turn) => (acks.get(turn.event) || []).filter((ack) => ack.answer.ok && ack.args.delivery === turn.id && !failedBefore(turn, ack));
  /** Two looks by one agent may overlap, so a turn may also have failed while the next look was still open. */
  const failedThen = (turn, next) => failedBefore(turn, next.call) && !workedOn(turn).length;
  /**
   * Whether a person wrote to any agent or made a task while a turn ran, and before `call`
   * was over. A silent turn may run until its event comes again.
   */
  const wroteDuring = (turn, call) => {
    const { deliveries } = events.get(turn.event);
    const next = deliveries[deliveries.indexOf(turn) + 1];
    const over = [...workedOn(turn), ...(next ? [next.call] : []), ...of('handBack').filter((one) => one.answer.returned?.includes(turn.event)
      && one.args.deliveries.some((given) => given.event === turn.event && given.delivery === turn.id))];
    return byPerson.some((write) => write.end > turn.call.start && write.start < call.end && !over.some((one) => one.end < write.start));
  };
  /**
   * Whether this news was surely told before the turn began, so that it was held no longer:
   * another turn that had it had worked by then. If one that had it failed, or a look that
   * may have had it was cut off, the server may have put it back, until the turn's own look
   * was over. No look that was over before `since` had it: then there was no such news yet.
   */
  const toldBefore = (turn, has, since) => {
    const { to } = events.get(turn.event);
    const others = [...events.values()].filter((event) => event.to === to).flatMap((event) => carrying(event, has)).filter((one) => one !== turn);
    return others.some((one) => workedOn(one).some((ack) => ack.end < turn.call.start))
      && !others.some((one) => failedThen(one, turn))
      && !cutPolls.some((one) => one.who === to && one.end > since && one.start < turn.call.end);
  };
  /**
   * How two events may both say it. 'turns': whenever it went from one of them to the
   * other, the turn that had it had failed. Or the id of one of them: it had news that was
   * held back, and its scheduled turn still ran when a person wrote and the news went
   * out in the other. Otherwise null. `wasHeld` is { since } for what can happen only once:
   * after a turn that told it, it isn't held any more, so nobody who writes sends it out.
   * `by` is what the looks are sorted by, 'start' or 'end'.
   */
  const inOrder = (by, one, other, has, wasHeld) => {
    const all = [...carrying(one, has), ...carrying(other, has)].sort((a, b) => a.call[by] - b.call[by]);
    for (const [n, next] of all.entries()) {
      const last = all[n - 1];
      if (!last || last.event === next.event) continue;
      if (wasHeld && all.slice(0, n).some((turn) => turn.event === last.event && timed(turn) && wroteDuring(turn, next.call)
        && !(wasHeld !== true && toldBefore(turn, has, wasHeld.since)))) return last.event;
      if (!failedThen(last, next)) return null;
    }
    return 'turns';
  };
  /** The same in either order: of two looks that overlap, the server may have answered either first. */
  const takeTurns = (...args) => inOrder('start', ...args) || inOrder('end', ...args);
  /** The events that say something, without those that another one took over from. */
  const saying = (to, has, wasHeld = false) => {
    const all = [...events.values()].filter((event) => event.to === to && carrying(event, has).length);
    const ranOn = [];
    for (const event of wasHeld ? all : []) {
      if (all.some((other) => other !== event && !ranOn.includes(other) && takeTurns(event, other, has, wasHeld) === event.id)) ranOn.push(event);
    }
    const rest = all.filter((event) => !ranOn.includes(event));
    const last = (event) => carrying(event, has).at(-1).call.start;
    const worked = (event) => carrying(event, has).some((turn) => workedOn(turn).length);
    // Of two that took turns, the one whose turn worked is left, or else the later one. So
    // a turn that failed can't hide that two others worked.
    const outlasts = (one, other) => (worked(one) === worked(other)
      ? last(one) > last(other) || (last(one) === last(other) && rest.indexOf(one) > rest.indexOf(other)) : worked(one));
    const left = rest.filter((event) => !rest.some((other) => other !== event && outlasts(other, event) && takeTurns(event, other, has, wasHeld)));
    // Not decided: whether the news also comes again when the turn that ran on fails. It
    // may do so in the same event, which isn't counted here, or in one other.
    for (const event of ranOn) {
      const again = left.findIndex((one) => failedThen(carrying(event, has).at(-1), carrying(one, has)[0]));
      if (left.length > 1 && again >= 0) left.splice(again, 1);
    }
    return left;
  };
  /**
   * Whether it is lost for certain: the event came again without it, no turn that had it
   * may have worked, and a person has written to the agent since, so nothing is kept back.
   */
  const lostByFailure = (to, has) => {
    const all = [...events.values()].filter((event) => event.to === to && carrying(event, has).length);
    if (!all.length || all.some((event) => mayHaveRead(event, has))) return null;
    const without = all.map((event) => event.deliveries[event.deliveries.indexOf(carrying(event, has).at(-1)) + 1]);
    if (without.some((one) => !one)) return null;
    const last = without.reduce((a, b) => (a.call.end > b.call.end ? a : b)).call;
    return of('post').some((call) => call.who === 'person' && call.answer.ok && call.args.to === to && call.start > last.end) ? last : null;
  };

  /** The start of the first create that may have made it. One that got no answer may have, before it was sent again. */
  const madeSince = ({ id, made }) => Math.min(...of('createTask').filter(({ answer, args, request }) => answer.task === id
    || (!answer.ok && ((request && request === made.request) || (args.source && args.source === made.args.source && args.title === made.args.title))))
    .map((call) => call.start));
  // One new task is one event's news. A reminder of it says that the task isn't new.
  for (const id of tasks.keys()) {
    const isNew = (item) => item.newTasks?.includes(id);
    const agentsTold = new Set([...events.values()].filter((event) => event.made?.includes(id)).map((event) => event.to));
    // Whether news of a task was held back, a server needn't say.
    const telling = [...agentsTold].flatMap((to) => saying(to, isNew, { since: madeSince(tasks.get(id)) }));
    const again = telling.find((event, n) => telling.slice(0, n).some((one) => one.to === event.to));
    if (again) fail('H2', again.deliveries[0].call, `${again.to} was told of the new task ${id} in ${telling.filter((one) => one.to === again.to).length} events`);
  }
  // The server may answer "fine" for an event it has given up on: nothing is left to end or to keep.
  const givenUp = (event, ack) => {
    const deliveries = deliveriesOf(event);
    const last = deliveries.filter((one) => one.call.end < ack.start).at(-1);
    return Boolean(last && limits.maxDeliveries && deliveries.indexOf(last) + 1 >= limits.maxDeliveries
      && ack.time - lastSign(last, ack) >= limits.redeliverMs);
  };
  for (const [event, list] of acks) {
    const deliveries = deliveriesOf(event);
    const first = list.find((call) => call.answer.ok);
    const newer = first && deliveries.slice(deliveries.findIndex((one) => one.id === first.args.delivery) + 1)
      .find((one) => one.call.end < first.start);
    // One that a restart cut off may have closed the event before, and then this one changes nothing.
    const closed = first && list.some((call) => maybe(call) && call.start < first.end
      && (!newer || deliveries.findIndex((one) => one.id === call.args.delivery) >= deliveries.indexOf(newer)));
    if (newer && !closed && !givenUp(event, first)) fail('H4', first, `${first.who} acked ${event} with a delivery that step ${newer.call.step} had replaced`);
  }

  // Nor can an old delivery keep an event, or hand it back.
  for (const call of [...of('renew'), ...of('handBack')]) {
    for (const one of call.args.deliveries) {
      const deliveries = deliveriesOf(one.event);
      const newer = deliveries.slice(deliveries.findIndex((each) => each.id === one.delivery) + 1)
        .find((each) => each.call.end < call.start);
      if (newer && (call.answer.renewed || call.answer.returned || []).includes(one.event)) {
        fail('H4', call, `${call.who} could ${call.op} ${one.event} with a delivery that step ${newer.call.step} had replaced`);
      }
    }
  }

  // ---- Claims (C rules), step by step.
  // task id -> { agent, call, override, from, claimedAt, until, atMost }: the hold
  // lasts until `until` for certain, and may not last beyond `atMost`.
  const holds = new Map();
  const hold = (task, call, more) => {
    const one = { agent: call.who, call, claimedAt: call.time, from: new Set(), boundBy: call.end, ...more };
    one.atMost = one.until;
    holds.set(task.id, one);
    task.holders.push(one);
  };
  const endedBetween = (task, held, claim) => task.mayEnd.some((call) => call.end > held.call.start && call.start < claim.end
    && (call.who === held.agent || call.who === task.maker));
  /** Whether its agent, or the one that made the task, may have let go of what `claim` gave before `later`. */
  const letGo = (task, claim, later) => task.mayEnd.some((call) => call !== later && [claim.who, task.maker].includes(call.who)
    && call.end > claim.start && call.start < later.end);
  /**
   * Whether the hold that `held` gave can have come after this claim, though the claim
   * was answered last: the two were under way together, and its agent, or the one that
   * made the task, let go in between. When `held` may be over too, the board tells,
   * unless this agent finished the task before that: then it had claimed it last.
   */
  const cameFirst = (task, claim, held, live) => {
    // A note that took back a hold that had run out may rest on a claim that is answered later.
    const from = held.again && overlapping(claim, held.again) ? task.claims.filter((one) => one.who === held.agent) : [held.call];
    if (!from.some((one) => overlapping(claim, one) && letGo(task, claim, one))) return false;
    if (live) return true;
    const next = boards.find((board) => board.start > claim.end);
    const done = finishing(task);
    return next?.answer.tasks.find((one) => one.task === task.id)?.holder !== claim.who
      && !(done?.who === claim.who && done.end > claim.start && done.start < next?.start && !putBack(task, done, next));
  };
  // The deliveries that an agent has in hand as it claims. Once an event went back, the turn
  // that gets it next is another one, and needn't keep the claim. An event that was
  // checkpointed is also named by itself.
  const inHand = (agent, claim) => new Set([...events.values()].flatMap((event) => {
    const latest = event.deliveries.filter((one) => one.call.end < claim.start).at(-1);
    if (!latest || event.to !== agent || handedBack(event.id, latest.id, claim)) return [];
    const ack = (acks.get(event.id) || []).find((call) => call.start < claim.end);
    if (ack) return !maybe(ack) && ack.args.checkpoint && ack.end < claim.start && !givenUp(event.id, ack) ? [event.id, ack.args.delivery] : [];
    return claim.time - lastSign(latest, claim) < limits.redeliverMs ? [latest.id] : [];
  }));
  /**
   * Whether the board has shown a task open between two calls. Then a claim that was
   * cut off before that didn't land, or it has ended: it can't explain anything later.
   */
  const openSince = (id, claim, call) => boards.some((board) => board.start > claim.end && board.end < call.start
    && board.answer.tasks.some((row) => row.task === id && row.state === 'open'));
  const steps = new Map();
  for (const call of calls) steps.set(call.step, [...(steps.get(call.step) || []), call]);

  /**
   * Whether the boards show that this release, block or new notes took effect, and that
   * nothing else can have done it: no other write, and for a release no claim that ran out.
   */
  const landed = (call) => {
    const { before, after, others } = around(call, boards, calls);
    if (!before || !after || others.some((one) => one.op !== 'renew' && (one.op !== 'tick' || call.op === 'release'))) return false;
    if (call.op === 'setNotes') return after.notesBy === call.who && before.notesBy !== call.who;
    if (call.op === 'block') return after.state === 'blocked' && before.state !== 'blocked';
    return after.state === 'open' && before.state !== 'open' && !(before.state === 'claimed' && before.until <= call.time);
  };

  const nextBoard = (call) => boards.find((board) => board.start > call.end) || { start: Infinity };

  /** Whether the board says that `one` came before the finish: the task is done, and nobody else has finished it since. */
  const stayed = (task, done, one) => {
    const next = nextBoard(one.end > done.end ? one : done);
    return next.answer?.tasks.find((row) => row.task === task.id)?.state === 'done'
      && !task.mayEnd.some((other) => other.op === 'complete' && other !== done && other.end > one.start && other.start < next.start);
  };
  /**
   * Whether the agent that finished a task may have put it back before `later`. It may do
   * so on purpose. Sending again a request that it made before the finish isn't on purpose.
   */
  const putBack = (task, done, later) => task.mayEnd.some((one) => one.op !== 'complete' && one.who === done.who
    && one.end > done.start && one.start < later.end
    && !(one.request < done.start && !overlapping(one, done)) && !stayed(task, done, one));
  /**
   * Work that was finished stays finished (C4). Only the first thing that goes
   * wrong with a finished task is reported: what follows is that task's second life.
   */
  const undone = (task, call, text) => {
    if (task.undone) return;
    task.undone = true;
    const done = finishing(task);
    // Of two finishes at the same moment, either may be the one that counted. So may one
    // before it that got no answer.
    if (task.mayEnd.some((one) => one.op === 'complete' && (one === done || overlapping(one, done) || maybe(one)) && putBack(task, one, call))) return;
    const by = task.ends.find((one) => one.op !== 'complete' && one.end > done.start && one.start < call.end);
    const last = task.holders.at(-1);
    const verb = by && (by.op === 'block' ? 'blocked' : 'released');
    const lost = by && by.who !== last?.agent ? `, which had lost it to ${last?.agent},` : '';
    const repeated = by && by.who === done.who;
    task.reported = true;
    fail('C4', by || call, `${task.id} was finished by ${done.who} at step ${done.step}, but ${text}${by
      ? `, since ${by.who}${lost} ${repeated ? 'sent again an earlier request that ' : ''}${verb} it at step ${by.step}` : ''}`, repeated ? 'repeated-release' : undefined);
  };

  /** `row` is one line of the board that `call` read. */
  const checkRow = (row, call) => {
    const task = tasks.get(row.task);
    if (!task) return;
    const settled = call.who === 'person';
    // In the middle of a step, only a row nobody is writing to says anything.
    if (!settled && calls.some((one) => overlapping(one, call) && one.op !== 'board' && one.op !== 'poll'
      && (one.args.task === row.task || ['tick', 'renew', 'restartServer'].includes(one.op)))) return;
    const held = holds.get(row.task);
    const end = finishing(task);
    if (end && end.end < call.start && !task.undone) {
      if (row.state !== 'done') undone(task, call, `the board says ${row.state}`);
      const { agent: last } = task.holders.at(-1) || {};
      if (row.state === 'done' && ![end.who, last].includes(row.notesBy) && !task.rewritten && !putBack(task, end, call)) {
        task.rewritten = true;
        fail('C4', call, `${end.who} finished ${row.task} at step ${end.step}, but ${row.notesBy}, which doesn't hold it, has replaced its notes`);
      }
      return;
    }
    const ended = held && endedBetween(task, held, call);
    if (held && !ended && !held.reported && held.until > call.time
      && !(row.state === 'claimed' && row.holder === held.agent && row.until >= held.until)) {
      held.reported = true;
      fail('C2', call, `${held.agent} was promised ${row.task} until ${held.until}, but at ${call.time} the board says `
        + `${row.state} by ${row.holder} until ${row.until}`);
      return;
    }
    if (row.state !== 'claimed' || row.until <= call.time || held?.reported) return;
    const gone = held && task.ends.find((one) => one.who === held.agent && one.start > (held.again || held.call).end && one.end < call.start);
    // It may have been given the task by a claim that got no answer, also after it let go.
    // A note can have done that too, for the agent that held it last.
    const gave = gone ? [...task.claims, ...of('note').filter((one) => one.args.task === task.id)] : task.claims;
    if ((held?.agent !== row.holder || gone) && gave.some((one) => maybe(one) && one.who === row.holder && one.start < call.end
      && (!held || one.end > (gone || held.call).start) && !openSince(row.task, one, call))) return;
    if (!held || held.agent !== row.holder) {
      fail('C2', call, `the board says ${row.holder} holds ${row.task}, but the last to be given it was ${held?.agent || 'nobody'}`);
    } else if (gone) {
      fail('C2', call, `the board says ${row.holder} holds ${row.task}, which it let go at step ${gone.step}`);
    } else if (row.until > held.atMost) {
      fail('C2', call, held.atMost < call.time
        ? `${row.holder}'s hold on ${row.task} ran out at ${held.atMost}, and came back without a claim`
        : `${row.holder} has ${row.task} until ${row.until}, longer than the ${held.atMost} it can keep it`);
    } else return;
    if (held) held.reported = true;
  };

  for (const inStep of steps.values()) {
    for (const call of inStep) {
      const task = tasks.get(call.args.task);
      const held = task && holds.get(task.id);
      const mine = held && held.agent === call.who;
      const live = held && held.until > call.time && !endedBetween(task, held, call);
      const done = task && finishing(task);
      const ok = did.get(call);

      const mayStart = (said) => {
        // Another claim of its own may have said that it means to go ahead: one at the
        // same moment, or one that got no answer.
        const override = said || task.claims.some((one) => one.who === call.who && one.args.override && one !== call
          && (overlapping(one, call) || (maybe(one) && one.start < call.end && !openSince(task.id, one, call))));
        const before = task.after && mayFinish(tasks.get(task.after));
        const waiting = Boolean(task.after) && !(before && before.start < call.end);
        if (waiting && !override) {
          fail('D1', call, `${call.who} ${call.op === 'note' ? 'got' : 'claimed'} ${task.id} while ${task.after}, which it waits on, was unfinished`);
        }
        return waiting;
      };
      // A note that says "you still hold it" is judged like a claim.
      const gives = ok && (call.op === 'claim' || (call.op === 'note' && call.answer.held));
      const over = gives && held && held.until > call.time && !mine && !(done && !task.undone && done.end < call.start) && cameFirst(task, call, held, live);
      if (over) {
        // The other agent holds it now, and this claim is judged by the wait alone.
        const override = call.args.override || task.holders.findLast((one) => one.agent === call.who)?.override;
        task.holders.splice(-1, 0, { agent: call.who, call, until: call.answer.until || call.time + limits.leaseMs, override });
        mayStart(override);
      } else if (call.op === 'claim' && ok) {
        if (live && !mine) fail('C1', call, `${call.who} claimed ${task.id} while ${held.agent} held it from step ${held.call.step}`);
        // A finish that lands during another agent's claim came after it: a finished task isn't claimed.
        if (done && done.end < call.end && overlapping(done, call) && ![call.who, task.maker].includes(done.who) && !(live && !mine) && !letGo(task, call, done) && !putBack(task, done, call)) {
          fail('C3', done, `${done.who} could finish ${task.id} while ${call.who} was claiming it`);
        }
        if (done && done.end < call.start) undone(task, call, `${call.who} could claim it at step ${call.step}`);
        // Those that were under way with it may have come later.
        const before = task.holders.findLast((one) => one.agent === call.who || one.call.end < call.start);
        const override = call.args.override || (before?.agent === call.who && before.override);
        const waiting = mayStart(override);
        // With no answer, the board says how long it was given, if it was.
        const { until = boards.find((board) => board.start > call.end)?.answer.tasks.find((one) => one.task === task.id)?.until } = call.answer;
        const { claimedAt = mine && live ? held.claimedAt : call.time } = call.answer;
        hold(task, call, { until, claimedAt, override: Boolean(override && (waiting || !call.args.override)), from: inHand(call.who, call) });
      }
      if (call.op === 'note' && call.answer.ok && !over) {
        const until = call.time + limits.leaseMs;
        if (call.answer.held) {
          if (live && !mine) fail('C3', call, `${call.who} was told it still holds ${task.id}, but ${held.agent} does`);
          // Its own release or block at the same moment may have come just after.
          else if (mine && !task.ends.some((one) => [held.agent, task.maker].includes(one.who)
            && one.end > (held.again || held.call).start && one.end < call.start)) {
            // When it had run out, somebody else may have freed the task until now.
            Object.assign(held, { until, atMost: until, kept: call, boundBy: call.end, ...(live ? {} : { again: call }) });
          } else {
            // A note that takes a task back is a claim. It is no new one if what ended the
            // hold may have come before it, or when it had run out and there was nothing to end.
            const override = Boolean(mine && held.override && !task.ends.some((one) => [held.agent, task.maker].includes(one.who)
              && one.start > (held.again || held.call).end && one.end < call.start && one.time < held.until));
            mayStart(override);
            hold(task, call, { until, override });
          }
        } else if (live && mine && (held.kept || held.call).end < call.start) {
          fail('C2', call, `${call.who} was told it doesn't hold ${task.id}, which it was promised until ${held.until}`);
        }
      }
      if (['note', 'claim'].includes(call.op) && maybe(call) && mine) {
        held.atMost = Math.max(held.atMost, call.time + limits.leaseMs);
        held.boundBy = call.end;
        if (call.op === 'claim') {
          // Renewals count from this claim, or still from the one before.
          held.mayCountFrom = call.time;
          const now = inHand(call.who, call);
          held.from = new Set([...held.from].filter((one) => now.has(one)));
        }
      }
      // What the task's maker has to hear about. A second copy changes nothing.
      if ((ok || (task?.surely && call === done)) && task && call.who !== task.maker && STATE_AFTER[call.op]) {
        const alone = !calls.some((one) => one !== call && one.args.task === task.id && outcome.get(one) !== 'no' && overlapping(one, call)
          && ['claim', 'complete', 'release', 'block'].includes(one.op) && one.request !== call.request);
        const wasHeld = held && mine && (held.again || held.call).end < call.start && held.until > call.time
          && !task.mayEnd.some((one) => one !== call && one.end > held.call.start && one.end < call.end);
        if (call.op === 'complete' ? done === call : !(done && done.start < call.end) && alone && wasHeld) task.changes.push(call);
      }
      const itsMaker = task && call.who === task.maker && (call.op === 'complete' || limits.makerMayOverride);
      if (['complete', 'release', 'block', 'setNotes'].includes(call.op) && ok && held && !itsMaker) {
        const verb = { complete: 'finish', setNotes: 'replace the notes of' }[call.op] || call.op;
        const had = task.holders.findLast((one) => one.agent === call.who);
        const after = had && task.holders[task.holders.indexOf(had) + 1];
        // Next to the claim itself either may have come first, and the board tells.
        // A finish can't have, since a finished task isn't claimed,
        // unless its finisher put it back.
        const since = held.again || held.call;
        const clear = call.op === 'complete' ? !(overlapping(call, since) && putBack(task, call, since)) : since.end < call.start;
        if (live && !mine && clear) fail('C3', call, `${call.who} could ${verb} ${task.id} while ${held.agent} held it from step ${held.call.step}`);
        else if ((call.op === 'complete' ? !done || done === call : !(done && done.start < call.end) && landed(call))
          && after && after.call.end < call.start && !limits.mayFinishAfterTakeover
          && !task.claims.some((one) => one.who === call.who && (overlapping(one, call) || (maybe(one) && one.end > after.call.start && one.start < call.end)))) {
          fail('C3', call, `${call.who} could ${verb} ${task.id} after losing it to ${after.agent}, whose own hold was over`, call.op === 'complete' ? 'finish-after-takeover' : undefined);
        }
      }
      // "Fine" to its own finisher changes nothing. What it does to others is judged
      // by the news they get (D2, D3). Its maker may hear it too, as long as the
      // first result stays. Another agent has no business finishing it again.
      const replaces = () => {
        const notesBy = (board) => board?.answer.tasks.find((one) => one.task === task.id)?.notesBy;
        return notesBy(boards.find((board) => board.start > call.end)) === call.who
          && notesBy(boards.findLast((board) => board.end < call.start)) !== call.who;
      };
      // No board shows whose finish counted. It may be this one, or an earlier one by the same agent.
      const eitherCounted = task?.unclear && task.mayEnd.some((one) => one.op === 'complete' && one.who === call.who
        && one.start <= call.start && overlapping(done, one));
      if (call.op === 'complete' && ok && done !== call && done.who !== call.who && !task.undone && !eitherCounted && (call.who !== task.maker || replaces())
        // The answer to its maker may have changed nothing, and then the board tells whose finish it was.
        && !putBack(task, done, call.who === task.maker ? nextBoard(call) : call)
        && !(overlapping(done, call) && putBack(task, call, done.who === task.maker ? nextBoard(call) : done))) {
        fail('C4', call, `${task.id} was finished twice, first at step ${done.step}`);
      }
      if (call.op === 'renew' && (call.answer.ok || call.answer.unknown)) {
        const kept = new Set(call.args.deliveries.filter(({ event }) => call.answer.renewed?.includes(event)
          || (acks.get(event) || []).some((ack) => ack.args.checkpoint && ack.answer.ok && ack.end < call.start))
          .flatMap((one) => [one.event, one.delivery]));
        for (const one of holds.values()) {
          if (one.agent !== call.who || !call.args.deliveries.some(({ event }) => mayHaveHad(call.who, event, one.boundBy))) continue;
          const until = Math.min(call.time + limits.leaseMs, one.claimedAt + limits.claimCapMs);
          const longest = Math.min(call.time + limits.leaseMs, (one.mayCountFrom || one.claimedAt) + limits.claimCapMs);
          if (one.atMost >= call.time) one.atMost = Math.max(one.atMost, longest);
          if (call.answer.ok && one.until > call.time && one.call.end < call.start && [...one.from].some((from) => kept.has(from))) {
            one.until = Math.max(one.until, until);
          }
        }
      }
      if (call.op === 'board' && call.answer.ok) call.answer.tasks.forEach((row) => checkRow(row, call));
    }
  }

  const end = of('end')[0];
  if (!end) return broken;

  // ---- Finished work reaches the agent that waited for it (D2).
  const notes = [...events.values()].flatMap((event) => event.finished.map((one) => ({ ...one, event })));
  /** Whether this finish was sent after the task was surely done, and it wasn't put back in between. Then it kept nothing back. */
  const finishedAgain = (first, call) => call.start > finishing(first)?.end && !putBack(first, finishing(first), call);
  /** Whether this news was kept back, or may have been. Then it goes out once a person has written, if not before. */
  const keptBack = (first, to) => first.mayEnd.some((call) => call.op === 'complete'
    && (call.answer.held?.includes(to) || (limits.startNewsMayWait && call.answer.unknown && !finishedAgain(first, call))));
  for (const { task: id, after, event, call } of notes) {
    const done = finishing(tasks.get(after));
    if (done && tasks.get(after).undone) continue;
    if (!(mayFinish(tasks.get(after))?.start < call.end)) fail('D2', call, `${event.to} was told ${after} is done before it was`);
    const same = notes.filter((one) => one.task === id && one.after === after && one.event.to === event.to);
    const has = (item) => item.finished.some((one) => one.task === id && one.after === after);
    const times = done && keptBack(tasks.get(after), event.to)
      ? saying(event.to, has, { since: mayFinish(tasks.get(after)).start }).length : same.length;
    if (times > 1 && same[0].event === event) {
      fail('D2', same[1].call, `${event.to} was told ${times} times that ${id} can start after ${after}`);
    }
  }
  for (const task of tasks.values()) {
    const done = task.after && finishing(tasks.get(task.after));
    if (!done || !task.to || task.to === done.who || task.made.end > done.start) continue;
    const restarted = calls.some((call) => call.op === 'restartServer' && call.step === done.step);
    if (limits.restartMayLoseWake && restarted) continue;
    if (task.claims.some((call) => call.args.override && call.start < done.end)) continue;
    const own = finishing(task);
    // It had a turn in between, or the work is still waiting for it. Not decided: whether it
    // still has to hear of a task that somebody, perhaps itself, has claimed by then.
    // News that was kept back is due only once a person has written to it, from the
    // next step on: the server may send it after it has answered that person.
    const due = (call) => !keptBack(tasks.get(task.after), task.to) || of('post').some((post) => post.who === 'person' && post.args.to === task.to
      && post.answer.ok && post.start > done.end && post.step < call.step);
    const hadTurn = of('poll').some((call) => call.who === task.to && call.answer.ok && call.step > done.step
      && (!own || call.end < own.start) && due(call)
      && !task.claims.some((claim) => claim.end > done.start && claim.start < call.end));
    const told = notes.some((one) => one.task === task.id && one.after === task.after && one.event.to === task.to);
    const crowded = limits.maxFinished && notes.some((one) => one.event.to === task.to && one.event.finished.length >= limits.maxFinished);
    if (hadTurn && !told && !crowded) {
      fail('D2', done, `${task.to} was never told that ${task.id} can start, now ${task.after} is done${restarted ? ', in a step with a restart' : ''}`);
    }
  }

  // ---- The agent that made a task hears once what another did with it (D3).
  const says = (id, state) => (item) => (item.settled || []).some((one) => one.task === id && one.state === state);
  for (const task of tasks.values()) {
    if (task.maker === 'person' || task.undone) continue;
    const itsEvents = [...events.values()].filter((event) => event.to === task.maker);
    const told = itsEvents.flatMap((event) => event.settled.filter((one) => one.task === task.id));
    const heardOf = itsEvents.flatMap((event) => event.heardOf.filter((one) => one.task === task.id));
    for (const state of Object.values(STATE_AFTER)) {
      const news = told.filter((one) => one.state === state);
      const made = task.mayEnd.filter((call) => STATE_AFTER[call.op] === state && call.who !== task.maker);
      // News of a claim that ran out isn't owed, and isn't wrong either.
      const ranOut = (one) => (state === 'open' ? task.holders.filter((held) => held.until <= one.call.time) : []);
      const early = news.find((one) => !ranOut(one).length && !made.some((call) => call.start < one.call.end));
      // A task can be put back twice, and then a turn that told of it may have told only the first.
      const most = made.length + (news.length ? ranOut(news.at(-1)).length : 0);
      const times = saying(task.maker, says(task.id, state), most > 1 || { since: made[0]?.start || 0 }).length;
      if (early || times > most) {
        fail('D3', (early || news.at(-1)).call, early ? `${task.maker} was told that its task ${task.id} is ${state} before it was`
          : `${task.maker} was told ${times} times that its task ${task.id} is ${state}`);
      }
    }
    for (const call of task.changes) {
      const state = STATE_AFTER[call.op];
      // Finishing it again is no other news, unless its maker does: then it knows.
      const next = calls.find((one) => one.args.task === task.id && outcome.get(one) !== 'no' && one.start > call.end
        && ['claim', 'complete', 'release', 'block'].includes(one.op)
        && !(state === 'done' && one.op === 'complete' && one.who !== task.maker));
      // It had a turn while this was still the news. One that is held may come later,
      // and a finish that got no answer can't say whether it was.
      const mayBeHeld = call.answer.unknown || call.answer.held?.includes(task.maker);
      const hadTurn = of('poll').some((one) => one.who === task.maker && one.answer.ok && one.step > call.step
        && one.time >= call.time + 60000 && (!next || (one.end < next.start && !mayBeHeld)));
      const heard = heardOf.some((one) => one.state === state && one.call.end > call.start)
        // "Your next task can start, because this one is done" says it too.
        || (state === 'done' && [...events.values()].some((event) => event.to === task.maker && event.finished.some((one) => one.after === task.id)));
      if (hadTurn && !heard) fail('D3', call, `${task.maker} made ${task.id} and was never told that ${call.who} left it ${state}`);
      else if (hadTurn && !next) {
        // The turn that was told may have failed, and the news not have come again.
        const lost = lostByFailure(task.maker, says(task.id, state));
        const alsoSaid = state === 'done' && [...events.values()].some((event) => event.to === task.maker && event.finished.some((one) => one.after === task.id));
        if (lost && !alsoSaid) fail('D3', lost, `the news for ${task.maker} that its task ${task.id} is ${state} was lost with a turn that failed`);
      }
    }
  }

  // ---- Every hand-off arrives, in one event (H1, H2).
  const posts = of('post').filter((call) => call.answer.ok);
  for (const call of posts) {
    const { message, reached = [], held = [], refused = [] } = call.answer;
    const { to } = call.args;
    if (![...reached, ...held, ...refused].includes(to)) fail('H1', call, `${call.who} was not told what became of its hand-off to ${to}`);
    if (refused.includes(to) && limits.handoffsKept) fail('H1', call, `the hand-off ${message} to ${to} was refused, not kept`);
    const holds = (item) => item.handoffs.some((one) => one.message === message);
    const reachedBy = [...events.values()].filter((event) => event.handoffs.includes(message));
    const inEvents = [...new Set(reachedBy.map((event) => event.to))].flatMap((one) => saying(one, holds, call.answer.held?.includes(one) && { since: call.start }));
    if (inEvents.length > 1) fail('H2', call, `${message} reached ${inEvents.map((event) => event.to)} in ${inEvents.length} events`);
    if (reachedBy.some((event) => event.to !== to)) fail('H1', call, `${message} for ${to} went to ${reachedBy.map((event) => event.to)}`);
    if (lostByFailure(to, holds)) fail('H1', lostByFailure(to, holds), `the hand-off ${message} from ${call.who} to ${to} was lost with a turn that failed`);
    // A server may hold one back until somebody writes to the agent, and no longer.
    const written = posts.some((one) => one.who === 'person' && one.args.to === to && one.start > call.end);
    if (!reachedBy.length && (reached.includes(to) || (held.includes(to) && written))) {
      fail('H1', call, `the hand-off ${message} from ${call.who} to ${to} was ${held.includes(to) ? 'held and never sent on' : 'lost'}`);
    }
  }
  for (const event of events.values()) {
    const settled = (acks.get(event.id) || []).length > 0;
    const last = event.deliveries.at(-1);
    // A poll that a restart cut off may have used up a delivery.
    const most = event.deliveries.length + of('poll').filter((call) => call.who === event.to && call.answer.unknown).length;
    if (!settled && (!limits.maxDeliveries || most < limits.maxDeliveries)) {
      fail('H5', last.call, `${event.id} was delivered to ${event.to} ${event.deliveries.length} time(s), never acked, and never came back`);
    } else if (!event.heard && !settled && !limits.mayGiveUpUnheard) {
      fail('H5', last.call, `${event.id} was given up after ${event.deliveries.length} deliveries, and ${event.to} never got one of them`);
    }
  }

  // ---- Everything ends (E rules).
  for (const loop of of('loopEnd').filter((one) => !one.args.quiet)) fail('E1', loop, `agents that ${loop.args.talk ? 'answer each other' : 'make tasks for each other'} were still waking each other when the loop was cut off`);
  if (!end.args.quiet) fail('E1', end, 'agents were still getting events when the run was cut off');
  if (limits.maxAnswers) {
    const depths = new Map();
    for (const call of posts) {
      const { replyTo, to } = call.args;
      const depth = replyTo ? depths.get(replyTo) + 1 : 0;
      depths.set(call.answer.message, depth);
      if (depth > limits.maxAnswers && call.answer.reached.includes(to)) {
        fail('E1', call, `${to} was woken by answer number ${depth} in a row, over ${limits.maxAnswers}`);
      }
    }
  }
  if (limits.burst) {
    const { pair, all, ms } = limits.burst;
    // An event is one turn, so events are counted, and not what they say. What an
    // agent did itself doesn't wake it. A wake counts from when it reached the agent.
    // Only a post's answer tells that at once. For the rest it lies between the agent's
    // last look at an empty inbox and the one that found the event, and never before
    // what caused it.
    const looks = of('poll').filter((call) => call.answer.unknown || (call.answer.ok && !call.answer.events.length));
    /** The last look that surely found nothing. One that was cut off may have taken an event with it. */
    const mostRecent = (since) => {
      const lost = since.findIndex((call) => call.answer.unknown);
      return (lost < 0 ? since : since.slice(0, lost)).at(-1);
    };
    const named = new Map(); // agent and task -> the first event that named the task to it
    for (const event of events.values()) {
      for (const id of event.tasks) {
        const key = `${event.to} ${id}`;
        if (!(named.get(key)?.deliveries[0].call.end < event.deliveries[0].call.end)) named.set(key, event);
      }
    }
    /** Newer news of a task may have taken the place of this, which the agent never heard. */
    const replaced = (event, call) => !(mostRecent(looks.filter((one) => one.who === event.to && one.end < event.deliveries[0].call.start))?.start > call.end)
      && ![...events.values()].some((one) => one.to === event.to && one.heardOf.some((news) => news.task === call.args.task
        && news.state === STATE_AFTER[call.op] && news.call.start > call.end && news.call.end < event.deliveries[0].call.start));
    /**
     * Creates that were cut off, and may have made a new task that this event names:
     * nobody was told of that task, or only when the same create was sent again.
     */
    const lostCreates = (event, found) => {
      const news = event.newTasks.filter((id) => named.get(`${event.to} ${id}`) === event).map((id) => tasks.get(id)?.made);
      return of('createTask').filter((call) => call.answer.unknown && call.args.to === event.to && call.start < found.end
        && news.some((made) => !made || made.start >= found.end || (made.request && made.request === call.request)));
    };
    const wakes = [...events.values()].flatMap((event) => {
      const found = event.deliveries[0].call;
      const posted = posts.filter((call) => event.handoffs.includes(call.answer.message));
      const lost = lostCreates(event, found);
      // One of those can have landed at any time while it was under way.
      const since = (call) => (lost.includes(call) ? call.start : call.end);
      const causes = [
        ...posted,
        ...event.newTasks.filter((id) => named.get(`${event.to} ${id}`) === event).map((id) => tasks.get(id)).filter((task) => task?.to === event.to).map((task) => task.made),
        ...event.settled.flatMap(({ task, state }) => tasks.get(task)?.mayEnd.filter((call) => STATE_AFTER[call.op] === state || replaced(event, call)) || []),
        ...event.strangers.flatMap(({ from }) => of('post').filter((call) => call.answer.unknown && call.who === from && call.args.to === event.to)),
        ...event.finished.flatMap(({ after }) => tasks.get(after)?.mayEnd.filter((call) => call.op === 'complete') || []),
        ...lost,
      ].filter((call) => call.start < found.end && call.who !== event.to).sort((a, b) => since(a) - since(b));
      const sure = causes.find((call) => call.op === 'post' && call.who !== 'person' && call.answer.reached?.includes(event.to));
      const may = sure ? causes.filter((call) => since(call) <= sure.end) : causes;
      if (may.every((call) => lost.includes(call))) return [];
      // What rides along on a turn of a person, a timer or a freed task is no wake by an agent.
      if ([...may.map((call) => call.who), ...event.strangers.map((one) => one.from)].includes('person') || ((event.finished.length || event.reminds) && may[0] !== sure)) return [];
      const end = sure || found;
      const mine = looks.filter((call) => call.who === event.to && call.end < end.start);
      // Each timer may have started one event before any of this joined it: its own
      // wake, or a reminder that the server's periodic work sent. The agent's next
      // look hands that event over, so what it finds later was started otherwise.
      const timer = (call) => (call.op === 'tick' || (call.op === 'schedule' && call.args.to === event.to))
        && call.start < end.end && !looked(event.to, call, end);
      const timers = calls.filter(timer).length;
      const first = sure === may[0] ? sure : mostRecent(mine.filter((call) => call.start > may[0].end)) || may[0];
      return [{
        first, last: end, from: [...new Set([...may.map((call) => call.who), ...event.strangers.map((one) => one.from)])], to: event.to, said: sure === may[0], by: may[0], look: found, timers,
      }];
    });
    /** The first wakes that surely fall into one stretch of `ms` in which no person wrote. */
    const tooMany = (list, most) => {
      for (const { first } of list) {
        const excused = new Map(); // look -> how many of its events the timers may have started
        const near = list.filter((one) => one.first.start >= first.start && one.last.time < first.time + ms
          // A person who writes may clear the count.
          && !byPerson.some((call) => call.end > first.start && call.start < one.last.end))
          .sort((a, b) => a.last.end - b.last.end)
          // Each timer started at most one of the events in a look, and it can be any of them.
          .filter(({ look, timers }) => {
            const so = excused.get(look) || 0;
            if (so < timers) excused.set(look, so + 1);
            return so >= timers;
          });
        const counted = !limits.burstMayRace ? near
          : near.filter((one, n) => !near.slice(0, n).some((other) => overlapping(other.last, one.last)));
        if (counted.length > most) return counted;
      }
      return null;
    };
    const judge = (list, how) => {
      const blame = (one, most, who) => {
        const over = tooMany(one, most);
        // Messages that are too many by themselves were reported already.
        if (!over || over.every((each) => each.said) !== one.every((each) => each.said)) return;
        const race = over.some((a) => over.some((b) => a !== b && a.said && b.said && overlapping(a.last, b.last)));
        fail('E2', over[most].last, `${who} ${over.length} times in ${ms} ms${how}${race ? ', some of them at the same moment' : ''}`, undefined, over.map((each) => (
          `${each.from.join(' or ')} woke ${each.to} ${each.first.time === each.last.time ? `at ${each.last.time / 1000} s`
            : `between ${each.first.time / 1000} and ${each.last.time / 1000} s`}, by ${each.by.op} at step ${each.by.step}`)));
      };
      const pairs = new Set(list.filter((one) => one.from.length === 1).map((one) => `${one.from[0]} ${one.to}`));
      for (const key of pairs) {
        const [from, to] = key.split(' ');
        blame(list.filter((one) => one.from.length === 1 && one.from[0] === from && one.to === to), pair, `${from} woke ${to}`);
      }
      blame(list, all, 'agents woke each other');
    };
    judge(wakes.filter((one) => one.said), ' by messages alone');
    if (wakes.some((one) => !one.said)) judge(wakes, ', new tasks and news counted');
  }
  const board = boards.at(-1);
  for (const row of board.answer.tasks) {
    // Reported as C4 already, with everything that waits on it.
    let stuckOn = tasks.get(row.task);
    if (!stuckOn) continue; // whoever made it never got its number
    while (stuckOn && !stuckOn.reported) stuckOn = tasks.get(stuckOn.after);
    if (row.state !== 'done' && !stuckOn) fail('E3', board, `${row.task} was never finished: ${row.state}`);
  }
  return broken.sort((a, b) => a.step - b.step);
}

module.exports = { check, RULES, STATES };

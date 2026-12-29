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
 *                  wake anyone; or null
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
const RULES = ['C1', 'C2', 'C3', 'C4', 'D1', 'D2', 'D3', 'H1', 'H2', 'H3', 'H4', 'H5', 'E1', 'E2', 'E3', 'S1'];

const STATE_AFTER = { complete: 'done', block: 'blocked', release: 'open' };
const overlapping = (a, b) => a.start < b.end && b.start < a.end;

/**
 * A call that a restart cut off has no answer, but it may have been carried out.
 * The board at the end of its step shows whether it was.
 */
const rowAfter = (call, boards) => boards.find((board) => board.start > call.end)
  ?.answer.tasks?.find((one) => one.task === call.args.task);
function carriedOut(call, boards) {
  if (!call.answer.unknown) return call.answer.ok;
  const row = rowAfter(call, boards);
  if (!row) return true;
  if (call.op === 'complete') return row.state === 'done';
  const its = row.state === 'claimed' && row.holder === call.who;
  if (call.op === 'claim') return its && row.until > call.time;
  if (call.op === 'block') return row.state === 'blocked';
  if (call.op === 'setNotes') return row.notesBy === call.who;
  return call.op === 'release' ? !its : true;
}

function check(history, limits) {
  const broken = [];
  // `kind` names an exact shape, so that an adapter can count it apart.
  const fail = (rule, call, text, kind) => broken.push({ rule, step: call.step, text, ...(kind ? { kind } : {}) });
  const calls = [...history].sort((a, b) => a.end - b.end);
  const of = (op) => calls.filter((call) => call.op === op);
  // What the board shows once a step is over. An agent may look in the middle of one.
  const boards = of('board').filter((call) => call.who === 'person' && call.answer.ok);
  const did = new Map(calls.map((call) => [call, carriedOut(call, boards)]));

  for (const call of calls) {
    if (call.answer.reason === 'error') fail('S1', call, `the server failed on ${call.op} by ${call.who}: ${call.answer.detail}`);
  }

  const tasks = new Map();
  for (const call of of('createTask')) {
    if (call.answer.ok) tasks.set(call.answer.task, {
      id: call.answer.task, ...call.args, made: call, maker: call.who, ends: [], claims: [], holders: [], changes: [],
    });
  }
  for (const call of calls) {
    const task = tasks.get(call.args.task);
    if (!task || !did.get(call)) continue;
    if (['complete', 'release', 'block'].includes(call.op)) task.ends.push(call);
    if (call.op === 'claim') task.claims.push(call);
  }
  const finishing = (task) => task.ends.find((call) => call.op === 'complete');

  // ---- What the inbox handed over, delivery by delivery (H rules).
  const events = new Map();
  const deliveriesOf = (event) => events.get(event)?.deliveries || [];
  const handedBack = (event, delivery, before) => of('handBack').some((call) => call.start < before.end
    && call.args.deliveries.some((one) => one.event === event && one.delivery === delivery)
    && (call.answer.unknown || call.answer.returned?.includes(event)));
  const acks = new Map();
  for (const call of of('ack')) {
    if (did.get(call)) acks.set(call.args.event, [...(acks.get(call.args.event) || []), call]);
  }
  const renewals = of('renew').filter((call) => call.answer.ok);
  const lastSign = (delivery, before) => renewals
    .filter((call) => call.end < before.start && call.answer.renewed.includes(delivery.event)
      && call.args.deliveries.some((one) => one.delivery === delivery.id))
    .reduce((latest, call) => Math.max(latest, call.time), delivery.time);

  // Its agent looked in the inbox after the task was made, and it wasn't there. So
  // making it didn't wake the agent, and the event that names it now has another cause.
  const passedOver = (id, call) => {
    const made = tasks.get(id)?.made;
    return Boolean(made) && of('poll').some((one) => one.who === call.who && one.answer.ok && one.step > made.step && one.end < call.start
      && !one.answer.events.some((event) => event.tasks?.includes(id)));
  };
  for (const call of of('poll')) {
    for (const item of call.answer.events || []) {
      const event = events.get(item.event) || {
        id: item.event, to: call.who, handoffs: [], finished: [], settled: [], tasks: [], newTasks: [], deliveries: [],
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
      event.deliveries.push({ event: item.event, id: item.delivery, time: call.time, call });
      event.handoffs = [...new Set([...event.handoffs, ...item.handoffs.map((one) => one.message)])];
      // It can gather more news while it waits to come again, or lose what is no longer true.
      const known = (one) => event.finished.some((old) => old.task === one.task && old.after === one.after);
      event.finished.push(...item.finished.filter((one) => !known(one)).map((one) => ({ ...one, call })));
      event.settled.push(...(item.settled || [])
        .filter((one) => !event.settled.some((old) => old.task === one.task && old.state === one.state))
        .map((one) => ({ ...one, call })));
      event.newTasks.push(...(item.newTasks || (item.tasks || []).filter((id) => !passedOver(id, call))).filter((id) => !event.newTasks.includes(id)));
      event.tasks.push(...(item.tasks || []).filter((id) => !event.tasks.includes(id)));
    }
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
    if (newer && !givenUp(event, first)) fail('H4', first, `${first.who} acked ${event} with a delivery that step ${newer.call.step} had replaced`);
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
    const one = { agent: call.who, call, claimedAt: call.time, from: new Set(), ...more };
    one.atMost = one.until;
    holds.set(task.id, one);
    task.holders.push(one);
  };
  const endedBetween = (task, held, claim) => task.ends.some((call) => call.end > held.call.start && call.start < claim.end
    && (call.who === held.agent || call.who === task.maker));
  const inHand = (agent, claim) => new Set([...events.values()].flatMap((event) => {
    const latest = event.deliveries.filter((one) => one.call.end < claim.start).at(-1);
    if (!latest || event.to !== agent || handedBack(event.id, latest.id, claim)) return [];
    const ack = (acks.get(event.id) || []).find((call) => call.start < claim.end);
    if (ack) return ack.args.checkpoint && ack.end < claim.start && !givenUp(event.id, ack) ? [event.id] : [];
    return claim.time - lastSign(latest, claim) < limits.redeliverMs ? [event.id] : [];
  }));
  const steps = new Map();
  for (const call of calls) steps.set(call.step, [...(steps.get(call.step) || []), call]);

  /**
   * Work that was finished stays finished (C4). Only the first thing that goes
   * wrong with a finished task is reported: what follows is that task's second life.
   */
  const undone = (task, call, text) => {
    if (task.undone) return;
    task.undone = true;
    const done = finishing(task);
    const by = task.ends.find((one) => one.op !== 'complete' && one.end > done.start && one.end < call.end);
    const last = task.holders.at(-1);
    const verb = by && (by.op === 'block' ? 'blocked' : 'released');
    const lost = by && by.who !== last?.agent ? `, which had lost it to ${last?.agent},` : '';
    // Its finisher may put a task back on purpose. A request that it first sent
    // before the finish is not on purpose.
    const own = by && by.who === done.who;
    const repeated = own && by.request < done.start;
    if (own && !repeated) return;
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
      if (row.state === 'done' && ![end.who, last].includes(row.notesBy) && !task.rewritten) {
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
    const gone = held && task.ends.find((one) => one.who === held.agent && one.start > held.call.end && one.end < call.start);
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

      const mayStart = (override) => {
        const before = task.after && finishing(tasks.get(task.after));
        const waiting = Boolean(task.after) && !(before && before.start < call.end);
        if (waiting && !override) {
          fail('D1', call, `${call.who} ${call.op === 'note' ? 'got' : 'claimed'} ${task.id} while ${task.after}, which it waits on, was unfinished`);
        }
        return waiting;
      };
      if (call.op === 'claim' && ok) {
        if (live && !mine) fail('C1', call, `${call.who} claimed ${task.id} while ${held.agent} held it from step ${held.call.step}`);
        // A finish that lands during another agent's claim came after it: a finished task isn't claimed.
        if (done && done.end < call.end && overlapping(done, call) && ![call.who, task.maker].includes(done.who) && !(live && !mine)) {
          fail('C3', done, `${done.who} could finish ${task.id} while ${call.who} was claiming it`);
        }
        if (done && done.end < call.start) undone(task, call, `${call.who} could claim it at step ${call.step}`);
        const override = call.args.override || (mine && held.override);
        const waiting = mayStart(override);
        // With no answer, the board says how long it was given, if it was.
        const { until = rowAfter(call, boards)?.until ?? call.time + limits.leaseMs } = call.answer;
        const { claimedAt = mine && live ? held.claimedAt : call.time } = call.answer;
        hold(task, call, { until, claimedAt, override: Boolean((waiting && override) || (mine && held.override)), from: inHand(call.who, call) });
      }
      if (call.op === 'note' && call.answer.ok) {
        const until = call.time + limits.leaseMs;
        if (call.answer.held) {
          if (live && !mine) fail('C3', call, `${call.who} was told it still holds ${task.id}, but ${held.agent} does`);
          // Its own release or block at the same moment may have come just after.
          else if (mine && !task.ends.some((one) => [held.agent, task.maker].includes(one.who)
            && one.end > held.call.start && one.end < call.start)) {
            Object.assign(held, { until, atMost: until, kept: call });
          } else {
            // A note that takes a task back is a claim.
            mayStart(false);
            hold(task, call, { until });
          }
        } else if (live && mine && (held.kept || held.call).end < call.start) {
          fail('C2', call, `${call.who} was told it doesn't hold ${task.id}, which it was promised until ${held.until}`);
        }
      }
      if (call.op === 'note' && call.answer.unknown && mine) held.atMost = call.time + limits.leaseMs;
      // What the task's maker has to hear about. A second copy changes nothing.
      if (ok && task && call.who !== task.maker && STATE_AFTER[call.op]) {
        const alone = !calls.some((one) => one !== call && one.args.task === task.id && did.get(one) && overlapping(one, call)
          && ['claim', 'complete', 'release', 'block'].includes(one.op) && one.request !== call.request);
        const wasHeld = held && mine && held.call.end < call.start && held.until > call.time
          && !task.ends.some((one) => one !== call && one.end > held.call.start && one.end < call.end);
        if (call.op === 'complete' ? done === call : !(done && done.start < call.end) && alone && wasHeld) task.changes.push(call);
      }
      const itsMaker = task && call.who === task.maker && (call.op === 'complete' || limits.makerMayOverride);
      if (['complete', 'release', 'block', 'setNotes'].includes(call.op) && ok && held && !itsMaker) {
        const verb = { complete: 'finish', setNotes: 'replace the notes of' }[call.op] || call.op;
        const had = task.holders.findLast((one) => one.agent === call.who);
        const after = had && task.holders[task.holders.indexOf(had) + 1];
        // Next to the claim itself either may have come first, and the board tells.
        // A finish can't have: a finished task isn't claimed.
        const clear = call.op === 'complete' || held.call.end < call.start;
        if (live && !mine && clear) fail('C3', call, `${call.who} could ${verb} ${task.id} while ${held.agent} held it from step ${held.call.step}`);
        else if ((!done || done === call) && after && after.call.end < call.start && !limits.mayFinishAfterTakeover
          && !task.claims.some((one) => one.who === call.who && overlapping(one, call))
          // Putting back what is already back changes nothing.
          && !(call.op === 'release' && task.ends.some((one) => one.op === 'release' && one !== call && one.start > after.call.start && one.end < call.start))) {
          fail('C3', call, `${call.who} could ${verb} ${task.id} after losing it to ${after.agent}, whose own hold was over`, call.op === 'complete' ? 'finish-after-takeover' : undefined);
        }
      }
      if (call.op === 'complete' && call.answer.ok && done !== call && done.answer.ok && !task.undone) {
        fail('C4', call, `${task.id} was finished twice, first at step ${done.step}`);
      }
      if (call.op === 'renew' && (call.answer.ok || call.answer.unknown)) {
        const kept = new Set(call.args.deliveries.map((one) => one.event).filter((event) => call.answer.renewed?.includes(event)
          || (acks.get(event) || []).some((ack) => ack.args.checkpoint && ack.answer.ok && ack.end < call.start)));
        for (const one of holds.values()) {
          if (one.agent !== call.who) continue;
          const until = Math.min(call.time + limits.leaseMs, one.claimedAt + limits.claimCapMs);
          if (one.atMost >= call.time) one.atMost = Math.max(one.atMost, until);
          if (call.answer.ok && one.until > call.time && one.call.end < call.start && [...one.from].some((event) => kept.has(event))) {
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
  for (const { task: id, after, event, call } of notes) {
    const done = finishing(tasks.get(after));
    if (done && tasks.get(after).undone) continue;
    if (!done || done.start > call.end) fail('D2', call, `${event.to} was told ${after} is done before it was`);
    const same = notes.filter((one) => one.task === id && one.after === after && one.event.to === event.to);
    if (same.length > 1 && same[0].event === event) {
      fail('D2', same[1].call, `${event.to} was told ${same.length} times that ${id} can start after ${after}`);
    }
  }
  for (const task of tasks.values()) {
    const done = task.after && finishing(tasks.get(task.after));
    if (!done || !task.to || task.to === done.who || task.made.end > done.start) continue;
    const restarted = calls.some((call) => call.op === 'restartServer' && call.step === done.step);
    if (limits.restartMayLoseWake && restarted) continue;
    if (task.claims.some((call) => call.args.override && call.start < done.end)) continue;
    const own = finishing(task);
    // It had a turn in between, or the work is still waiting for it.
    const hadTurn = of('poll').some((call) => call.who === task.to && call.answer.ok && call.step > done.step
      && (!own || call.end < own.start));
    const told = notes.some((one) => one.task === task.id && one.after === task.after && one.event.to === task.to);
    const crowded = limits.maxFinished && notes.some((one) => one.event.to === task.to && one.event.finished.length >= limits.maxFinished);
    if (hadTurn && !told && !crowded) {
      fail('D2', done, `${task.to} was never told that ${task.id} can start, now ${task.after} is done${restarted ? ', in a step with a restart' : ''}`);
    }
  }

  // ---- The agent that made a task hears once what another did with it (D3).
  for (const task of tasks.values()) {
    if (task.maker === 'person' || task.undone) continue;
    const told = [...events.values()].filter((event) => event.to === task.maker)
      .flatMap((event) => event.settled.filter((one) => one.task === task.id));
    for (const state of Object.values(STATE_AFTER)) {
      const news = told.filter((one) => one.state === state);
      const made = task.ends.filter((call) => STATE_AFTER[call.op] === state && call.who !== task.maker);
      const early = news.find((one) => !made.some((call) => call.start < one.call.end));
      if (early || news.length > made.length) {
        fail('D3', (early || news.at(-1)).call, early ? `${task.maker} was told that its task ${task.id} is ${state} before it was`
          : `${task.maker} was told ${news.length} times that its task ${task.id} is ${state}`);
      }
    }
    for (const call of task.changes) {
      const state = STATE_AFTER[call.op];
      const next = calls.find((one) => one.args.task === task.id && did.get(one) && one.start > call.end
        && ['claim', 'complete', 'release', 'block'].includes(one.op));
      // It had a turn while this was still the news. One that is held may come later.
      const hadTurn = of('poll').some((one) => one.who === task.maker && one.answer.ok && one.step > call.step
        && one.time >= call.time + 60000 && (!next || (one.end < next.start && !call.answer.held?.includes(task.maker))));
      const heard = told.some((one) => one.state === state && one.call.end > call.start)
        // "Your next task can start, because this one is done" says it too.
        || (state === 'done' && [...events.values()].some((event) => event.to === task.maker && event.finished.some((one) => one.after === task.id)));
      if (hadTurn && !heard) fail('D3', call, `${task.maker} made ${task.id} and was never told that ${call.who} left it ${state}`);
    }
  }

  // ---- Every hand-off arrives, in one event (H1, H2).
  const posts = of('post').filter((call) => call.answer.ok);
  for (const call of posts) {
    const { message, reached = [], held = [], refused = [] } = call.answer;
    const { to } = call.args;
    if (![...reached, ...held, ...refused].includes(to)) fail('H1', call, `${call.who} was not told what became of its hand-off to ${to}`);
    if (refused.includes(to) && limits.handoffsKept) fail('H1', call, `the hand-off ${message} to ${to} was refused, not kept`);
    const carrying = [...events.values()].filter((event) => event.handoffs.includes(message));
    if (carrying.length > 1) fail('H2', call, `${message} reached ${carrying.map((event) => event.to)} in ${carrying.length} events`);
    if (carrying.some((event) => event.to !== to)) fail('H1', call, `${message} for ${to} went to ${carrying.map((event) => event.to)}`);
    // A server may hold one back until somebody writes to the agent, and no longer.
    const written = posts.some((one) => one.who === 'person' && one.args.to === to && one.start > call.end);
    if (!carrying.length && (reached.includes(to) || (held.includes(to) && written))) {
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
  const loop = of('loopEnd')[0];
  if (loop && !loop.args.quiet) fail('E1', loop, 'agents that make tasks for each other were still waking each other when the loop was cut off');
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
    // Hand-offs that travel in one event cause one turn, so events are counted.
    const wakes = new Map();
    for (const call of posts) {
      if (call.who === 'person' || !call.answer.reached.includes(call.args.to)) continue;
      const event = [...events.values()].find((one) => one.handoffs.includes(call.answer.message));
      if (event && !wakes.has(event.id)) wakes.set(event.id, call);
    }
    const list = [...wakes.values()];
    for (const call of list) {
      const recent = list.filter((one) => one.end <= call.end && one.time > call.time - ms
        && !(limits.burstMayRace && one !== call && overlapping(one, call)));
      const same = recent.filter((one) => one.who === call.who && one.args.to === call.args.to);
      const race = recent.some((one) => one !== call && overlapping(one, call)) ? ', some of them at the same moment' : '';
      if (same.length > pair) fail('E2', call, `${call.who} woke ${call.args.to} ${same.length} times in ${ms} ms${race}`);
      if (recent.length > all) fail('E2', call, `agents woke each other ${recent.length} times in ${ms} ms${race}`);
    }
    // The same limits with new tasks, and the news of finished ones, counted too.
    // One event is one wake, and belongs to the first thing in it.
    // An event that only reminds of a task, or tells of its claim, wasn't caused by making it.
    const causes = [...events.values()].flatMap((event) => {
      const byPost = wakes.get(event.id);
      const byTask = event.newTasks.map((id) => tasks.get(id)).filter((task) => task && task.to === event.to && task.maker !== 'person'
        && task.maker !== event.to && !task.made.answer.held?.includes(event.to)
        && ![...events.values()].some((one) => one !== event && one.to === event.to && one.tasks.includes(task.id)
          && one.deliveries[0].call.end < event.deliveries[0].call.end)).map((task) => task.made);
      const byNews = event.settled.flatMap(({ task, state }) => tasks.get(task)?.changes
        .filter((call) => STATE_AFTER[call.op] === state && !call.answer.held?.includes(event.to)) || []);
      const first = [byPost, ...byTask, ...byNews].filter(Boolean).sort((a, b) => a.end - b.end)[0];
      return first ? [{ call: first, from: first.who, to: event.to, more: first !== byPost }] : [];
    }).sort((a, b) => a.call.end - b.call.end);
    const said = new Set();
    for (const { call, from, to } of causes) {
      const recent = causes.filter((one) => one.call.end <= call.end && one.call.time > call.time - ms
        && !(limits.burstMayRace && one.call !== call && overlapping(one.call, call)));
      if (!recent.some((one) => one.more)) continue; // counted above
      const same = recent.filter((one) => one.from === from && one.to === to);
      if (same.length > pair && !said.has(`${from} ${to}`)) {
        said.add(`${from} ${to}`);
        fail('E2', call, `${from} woke ${to} ${same.length} times in ${ms} ms, new tasks counted`);
      }
      if (recent.length > all && !said.has('all')) {
        said.add('all');
        fail('E2', call, `agents woke each other ${recent.length} times in ${ms} ms, new tasks counted`);
      }
    }
  }
  const board = boards.at(-1);
  for (const row of board.answer.tasks) {
    // Reported as C4 already, with everything that waits on it.
    let stuckOn = tasks.get(row.task);
    if (!stuckOn) continue; // whoever made it never got its number
    while (stuckOn && !stuckOn.undone) stuckOn = tasks.get(stuckOn.after);
    if (row.state !== 'done' && !stuckOn) fail('E3', board, `${row.task} was never finished: ${row.state}`);
  }
  return broken.sort((a, b) => a.step - b.step);
}

module.exports = { check, RULES };

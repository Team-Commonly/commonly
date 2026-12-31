// What the test does, and what is owed for it. Every step is a normal API call.
//
// setup    brings the case to the moment before the action (both servers up). In a
//          list, each step starts once the wakes of the one before are closed
// request  the one call that a kill may cut
//          (none: the case only waits, so there is nothing to cut)
// own      the write that saves what the action is about. A kill before it puts
//          nothing at risk. `after` sees through the API whether it was saved;
//          with `ownInLog` it can't, and the write must be confirmed in the log
// apart    two owed things that the server saves side by side: see gapsOf
// holds    the wake is one that the server should hold, since agents woke one another
//          too often. If it holds none, the case isn't tested
// onEvent  answers one delivery itself; without it every delivery is closed
// after    reads through the API what was saved, and lists what is owed for it
//
// The rule names are the report's: see README.md.
import { randomBytes } from 'node:crypto';
import { must, sleep } from './api.mjs';
import {
  aboutMessage, aboutTask, chatLine, eventFor, judgeActivity, judgeLines, judgeWhole, LATER, names, ownWrite,
} from './judge.mjs';
import { ack, poll, record } from './world.mjs';

const word = () => randomBytes(4).toString('hex');
const tasks = (podId) => `/api/v1/tasks/${podId}`;

async function readTask(base, w, find) {
  const list = await must(base, 'GET', tasks(w.podId), { ...w.a });
  return (list.tasks || list).find(find) || null;
}
async function createTask(base, w, who, body) {
  const made = await must(base, 'POST', tasks(w.podId), { ...who, body: { title: `kill test ${word()}`, ...body } });
  return made.task;
}
const claim = (base, w, who, task) => must(base, 'POST', `${tasks(w.podId)}/${task.taskId}/claim`, { ...who, body: { continueAnyway: true } });
const edit = (w, who, task, body) => ({ who, method: 'PATCH', path: `${tasks(w.podId)}/${task.taskId}`, body: { continueAnyway: true, ...body } });
// Fields, never the server's own words: a new entry in the history, and text that the test wrote.
const noted = (task, since) => (task.updates || []).some((u) => u.author && Date.parse(u.createdAt) >= since);
const has = (task, text) => JSON.stringify(task).includes(text);
const namesOf = (...tasks_) => tasks_.filter(Boolean).flatMap((task) => [task.taskId, task.title]).filter(Boolean);

// `owed`: the write that saves it, so that the log shows which kills came before.
const wake = (rule, thing, to, matches, owed = eventFor(to.name)) => ({ type: 'wake', rule, thing, to, matches, owed });
// `missed`: the agent whose polls would have shown it. If they failed, a broken result says nothing.
const state = (rule, thing, result) => ({ type: 'state', rule, thing, ...result });
const whole = (checks) => state('saved whole', 'the change', { ...judgeWhole(checks), owed: { cantTell: 'the write log shows no kill between two parts of the change' } });

const BOTH = ['new agents', 'agents that finished a turn'];
const WAKE = 'saved change and its wake';
const CREATOR = 'the creator is told';
export const CLAIM_LINE = 'the line about the claim';
// How often one agent may wake another before the server holds the next wake (run.mjs sets it).
export const WAKES_PER_PAIR = 4;

/** Everything a person's activity page is built from, one entry per item. */
async function activityOf(base, who) {
  const feed = await must(base, 'GET', '/api/activity/feed?limit=50', { ...who });
  const queue = await must(base, 'GET', '/api/activity/decision-queue?limit=50', { ...who });
  const items = (list, place) => (list || []).map((item) => ({ place, id: String(item.id || item._id || item.attentionItemId), text: JSON.stringify(item) }));
  return [...items(feed.activities, 'feed'), ...items(queue.items, 'waiting for you')];
}

/**
 * A task of a1 or person a, assigned to b1 and held by one of b's agents.
 * Another task, b2's, waits on it when `waiting` is set.
 */
const heldTask = ({ creator, holder, waiting }) => async (base, w) => {
  const task = await createTask(base, w, w[creator], { assignee: w.b1.name });
  const waiter = waiting && await createTask(base, w, w[creator], { assignee: w.b2.name, dep: task.taskId });
  await claim(base, w, w[holder], task);
  if (creator !== 'a') return { task, waiter };
  await sleep(1000);
  return { task, waiter, before: (await activityOf(base, w.a)).map((item) => `${item.place}/${item.id}`) };
};

/** What whoever created the task is owed when someone else changes its state. */
async function creatorTold(base, w, c, creator) {
  if (creator !== 'a') return [wake(CREATOR, 'the agent that created it', w[creator], aboutTask(namesOf(c.task)))];
  const { told, once } = judgeActivity(await activityOf(base, w.a), c.before, namesOf(c.task));
  const owed = { cantTell: 'the write log can\'t tell which write shows it to a person' };
  return [state(CREATOR, 'the person who created it', { ...told, owed }), state('told once', 'the person who created it', { ...once, owed })];
}

// The person's version of a case owes only what differs: what the person sees.
const forBothCreators = (make) => [
  { ...make('a1'), variants: BOTH },
  { ...make('a'), variants: ['new agents'] },
];
const createdBy = (creator) => (creator === 'a' ? 'a person created' : 'another owner\'s agent created');

const finish = (creator) => ({
  name: `finish a task that ${createdBy(creator)}`,
  setup: heldTask({ creator, holder: 'b1', waiting: true }),
  own: 'mongo:tasks:update',
  request: (w, c) => ({
    who: w.b1, method: 'POST', path: `${tasks(w.podId)}/${c.task.taskId}/complete`, body: { notes: 'kill test result', continueAnyway: true },
  }),
  async after(base, w, c, run) {
    const task = await readTask(base, w, (t) => t.taskId === c.task.taskId);
    if (task?.status !== 'done') return null;
    const told = await creatorTold(base, w, c, creator);
    if (creator === 'a') return told;
    return [
      whole({ 'its result': has(task, 'kill test result'), 'when it was finished': Boolean(task.completedAt), 'who finished it': Boolean(task.settledByUserId) || noted(task, run.sentAt) }),
      wake(WAKE, 'the agent whose task waited on it', w.b2, aboutTask(namesOf(c.task, c.waiter))),
      ...told,
    ];
  },
});

// b2 holds a task that is assigned to b1, and changes its state.
const giveBack = (verb, status) => (creator) => ({
  name: `${verb} a task that ${createdBy(creator)}`,
  setup: heldTask({ creator, holder: 'b2' }),
  own: 'mongo:tasks:update',
  request: (w, c) => edit(w, w.b2, c.task, { status, notes: 'kill test reason' }),
  async after(base, w, c, run) {
    const task = await readTask(base, w, (t) => t.taskId === c.task.taskId);
    if (task?.status !== status) return null;
    const told = await creatorTold(base, w, c, creator);
    if (creator === 'a') return told;
    return [
      whole({ 'its reason': has(task, 'kill test reason'), 'who changed it': noted(task, run.sentAt), 'the end of the claim': task.leaseState !== 'held' }),
      wake(WAKE, 'the assigned agent', w.b1, aboutTask(namesOf(c.task))),
      ...told,
    ];
  },
});

const taskActions = [
  {
    name: 'create a task for another owner\'s agent',
    variants: BOTH,
    async setup() { return { title: `kill test ${word()}` }; },
    own: 'mongo:tasks:insert',
    request: (w, c) => ({ who: w.a1, method: 'POST', path: tasks(w.podId), body: { title: c.title, assignee: w.b1.name } }),
    async after(base, w, c, run) {
      const task = await readTask(base, w, (t) => t.title === c.title);
      if (!task) return null;
      return [
        whole({ assignee: task.assignee === w.b1.name, 'who created it': Boolean(task.createdByUserId) || noted(task, run.sentAt) }),
        wake(WAKE, 'the assigned agent', w.b1, aboutTask(namesOf(task))),
      ];
    },
  },
  ...forBothCreators(finish),
  {
    name: 'give a task to another agent',
    variants: BOTH,
    setup: async (base, w) => ({ task: await createTask(base, w, w.a1, { assignee: w.b1.name }) }),
    own: 'mongo:tasks:update',
    request: (w, c) => edit(w, w.a1, c.task, { assignee: w.b2.name }),
    async after(base, w, c, run) {
      const task = await readTask(base, w, (t) => t.taskId === c.task.taskId);
      if (task?.assignee !== w.b2.name) return null;
      return [
        whole({ 'who changed it': noted(task, run.sentAt) }),
        wake(WAKE, 'the agent that got it', w.b2, aboutTask(namesOf(task))),
        wake(WAKE, 'the agent that had it', w.b1, aboutTask(namesOf(task))),
      ];
    },
  },
  ...forBothCreators(giveBack('release', 'pending')),
  ...forBothCreators(giveBack('block', 'blocked')),
  {
    name: 'claim a task',
    async setup(base, w) {
      const task = await createTask(base, w, w.a1, { assignee: w.b1.name });
      await sleep(1000);
      return { task, before: (await linesAbout(base, w, task)).map((m) => m.id) };
    },
    own: 'mongo:tasks:update',
    // Quiet lines for other agents, and the line in the chat. A server that stops between them owes the latter alone.
    apart: { first: 'mongo:agentevents:insert', then: 'pg:messages:insert:1' },
    request: (w, c) => ({ who: w.b1, method: 'POST', path: `${tasks(w.podId)}/${c.task.taskId}/claim`, body: { continueAnyway: true } }),
    async after(base, w, c) {
      const task = await readTask(base, w, (t) => t.taskId === c.task.taskId);
      if (task?.status !== 'claimed') return null;
      const fresh = (await linesAbout(base, w, task)).filter((m) => !c.before.includes(m.id));
      const { told, once } = judgeLines(fresh.map((m) => String(m.content)));
      return [
        whole({ 'who holds it': Boolean(task.claimedBy), 'when the claim ends': Boolean(task.claimExpiresAt) }),
        state('saved change and its line in the chat', 'the claim', { ...told, owed: chatLine }),
        state('told once', CLAIM_LINE, { ...once, owed: chatLine }),
      ];
    },
  },
];

async function messagesOf(base, w) {
  const list = await must(base, 'GET', `/api/messages/${w.podId}?limit=100`, { ...w.a });
  return Array.isArray(list) ? list : list.messages || [];
}
const linesAbout = async (base, w, task) => (await messagesOf(base, w)).filter((m) => namesOf(task).some((name) => names(JSON.stringify(m), name)));
const say = (w, who, body) => ({
  who,
  method: 'POST',
  path: who.kind === 'person' ? `/api/messages/${w.podId}` : `/api/agents/runtime/pods/${w.podId}/messages`,
  body: { ...body, ...(who.kind === 'agent' ? { continueAnyway: true } : {}) },
});
const post = async (base, w, who, body) => { const r = say(w, who, body); return must(base, r.method, r.path, { ...r.who, body: r.body }); };

const messageWake = (thing) => async (base, w, c) => {
  const message = (await messagesOf(base, w)).find((m) => String(m.content).includes(c.text));
  if (!message) return null;
  const ids = [message.id, message.pgId].filter(Boolean);
  return [
    ...(c.replyTo ? [whole({ 'the message it answers': [message.replyTo?.id, message.reply_to_message_id].some((id) => String(id) === String(c.replyTo)) })] : []),
    wake('saved message and its wake', thing, w.b1, aboutMessage(ids, c.text)),
  ];
};

const chatActions = [
  {
    name: 'an agent\'s message names an agent',
    async setup() { return { text: `kill test ${word()}` }; },
    own: 'pg:messages:insert',
    request: (w, c) => say(w, w.a1, { content: `@${w.b1.name} ${c.text}` }),
    after: messageWake('the named agent'),
  },
  {
    name: 'an agent wakes another once too often',
    holds: true,
    // With tasks: an agent may write only a few messages in a row.
    setup: [
      ...Array(WAKES_PER_PAIR).fill(async (base, w) => { await createTask(base, w, w.a1, { assignee: w.b1.name }); }),
      async () => ({ text: `kill test ${word()}` }),
    ],
    own: 'pg:messages:insert',
    request: (w, c) => say(w, w.a1, { content: `@${w.b1.name} ${c.text}` }),
    after: messageWake('the named agent'),
  },
  {
    name: 'a person\'s message names an agent',
    async setup() { return { text: `kill test ${word()}` }; },
    own: 'pg:messages:insert',
    request: (w, c) => say(w, w.a, { content: `@${w.b1.name} ${c.text}` }),
    after: messageWake('the named agent'),
  },
  {
    name: 'a person answers an agent\'s message',
    async setup(base, w) {
      const first = `kill test ${word()}`;
      await post(base, w, w.b1, { content: first });
      const message = (await messagesOf(base, w)).find((m) => String(m.content).includes(first));
      if (!message) throw new Error('setup: the agent\'s message wasn\'t saved');
      return { text: `kill test ${word()}`, replyTo: message.id };
    },
    own: 'pg:messages:insert',
    request: (w, c) => say(w, w.a, { content: c.text, replyToMessageId: c.replyTo }),
    after: messageWake('the answered agent'),
  },
];

/** A wake for b1 that waits on the server. With `taken`, b1 has it and hasn't answered. */
const waitingWake = ({ taken }) => async (base, w) => {
  const text = `kill test ${word()}`;
  await post(base, w, w.a, { content: `@${w.b1.name} ${text}` });
  const message = (await messagesOf(base, w)).find((m) => String(m.content).includes(text));
  const matches = aboutMessage([message.id], text);
  await sleep(2000);
  if (!taken) return { matches };
  for (let turn = 0; turn < 10; turn += 1) {
    const events = (await poll(base, w.b1)).json?.events || [];
    record(w.b1, events);
    const event = events.find(matches);
    if (event) return { matches, event };
    await sleep(500);
  }
  throw new Error('setup: the wake never came');
};
/** Is this delivery still open? Only then can the agent renew it. A closed one may be refused in any way. */
async function isOpen(base, who, event) {
  const body = { events: [{ eventId: String(event._id), deliveryId: event.payload?.deliveryId }] };
  const answer = await must(base, 'POST', '/api/agents/runtime/events/renew', { ...who, body, allow: [400, 404, 409, 410] });
  return Boolean(answer.json?.renewed?.length);
}
const deliveriesSince = (who, event, since) => (who.events.get(String(event._id))?.deliveries || []).filter((d) => d.at > since);

const deliveryActions = [
  {
    name: 'an agent asks for its events',
    keepsEvents: true,
    setup: waitingWake({ taken: false }),
    own: 'mongo:agentevents:update',
    ownInLog: true,
    request: (w) => ({ who: w.b1, method: 'GET', path: '/api/agents/runtime/events?limit=20' }),
    // The answer is thrown away, whether it arrives or not: the event has to come again.
    after: async (base, w, c) => [wake('an unanswered delivery comes back', 'the wake that was being handed over', w.b1, c.matches, LATER)],
  },
  {
    name: 'an agent closes a delivery',
    keepsEvents: true,
    setup: waitingWake({ taken: true }),
    own: 'mongo:agentevents:update',
    ownInLog: true,
    request: (w, c) => ({
      who: w.b1,
      method: 'POST',
      path: `/api/agents/runtime/events/${c.event._id}/ack`,
      body: { deliveryId: c.event.payload?.deliveryId, result: { outcome: 'acknowledged' } },
    }),
    async after(base, w, c, run) {
      const back = deliveriesSince(w.b1, c.event, run.sentAt).length > 0;
      const rule = 'closed, or it comes back';
      const says = (result) => [state(rule, 'the delivery', { ...result, owed: LATER })];
      if (back) return says(run.answer.ok ? { verdict: 'broken', missing: 'the server said closed, and it came back' } : { verdict: 'kept' });
      if (await isOpen(base, w.b1, c.event)) return says({ verdict: 'broken', never: true, missing: 'still open, and it never came back', missed: w.b1 });
      // Neither back nor open. What a repeated close answers proves nothing: each server has its own way.
      if (run.answer.ok || ownWrite(run.writes, this.own) > 0) return says({ verdict: 'kept' });
      return says(run.writes.some((l) => l.t !== 'kill') ? { verdict: null, doubt: true, missing: 'can\'t tell whether it was closed' }
        : { verdict: 'broken', never: true, missing: 'never closed, and it never came back', missed: w.b1 });
    },
  },
  {
    name: 'an agent takes a delivery and goes silent',
    keepsEvents: true,
    setup: waitingWake({ taken: true }),
    async onEvent(base, who, event, c) {
      if (!c.event || String(event._id) !== String(c.event._id) || c.late) return false;
      c.late = await ack(base, who, c.event, { outcome: 'acknowledged' });
      // The old delivery isn't the latest any more. Unless it was refused: did it close the event?
      c.refused = c.late.status >= 400 && c.late.status < 500;
      c.closedByOld = !c.refused && !await isOpen(base, who, event);
      c.current = await ack(base, who, event, { outcome: 'acknowledged' });
      return true;
    },
    async after(base, w, c) {
      if (!c.late) return [state('an unanswered delivery comes back', 'the wake of a silent agent', { verdict: 'broken', never: true, missing: 'it never came back', missed: w.b1 })];
      return [
        state('an unanswered delivery comes back', 'the wake of a silent agent', { verdict: 'kept' }),
        state('only the latest delivery counts', 'the old delivery', c.closedByOld ? { verdict: 'broken', missing: 'closing the old delivery closed the event' }
          : c.refused ? { verdict: 'kept' }
            : { verdict: null, doubt: true, missing: `the old close closed nothing but was answered with ${c.late.status}, and the test can't tell what that meant` }),
        state('only the latest delivery counts', 'the new delivery', c.current.ok ? { verdict: 'kept' }
          : { verdict: 'broken', missing: `closing the new delivery answered ${c.current.status}` }),
      ];
    },
  },
];

export const actions = [...taskActions, ...chatActions, ...deliveryActions];

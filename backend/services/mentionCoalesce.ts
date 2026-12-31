/**
 * The shape of ADR-018 D6.5: a second mention of one agent in one place.
 *
 * A mention joins an earlier row only before anything has claimed that row: a
 * claimed row's turn may be running and could not read it, even after a requeue
 * has put the row back to pending. Everything here is pure; the reads and the
 * compare-and-set live in AgentEventService.enqueueEvent, the one place every
 * runtime's mentions pass through.
 */

import { Types } from 'mongoose';
import { HEARD_FIRST, heardItFirst } from './unnamedMessage';

type Payload = Record<string, unknown>;

/** Rows per (agent, pod, place) worth reading: a live queue here is short. */
export const LIVE_MENTION_LIMIT = 5;
/** Messages one row can carry beyond its own. Bounds the prompt, not the delivery: the next one opens a row. */
export const MAX_COALESCED = 8;
/**
 * A delivered row older than this is not a running turn. It is the default
 * requeue threshold: a live driver renews deliveredAt, so past this the row is
 * waiting to be requeued, and saying "while your turn was running" would be false.
 */
export const RUNNING_TURN_WINDOW_MS = 10 * 60 * 1000;
/**
 * The oldest row a mention may join. A joined message shares the row's age, so
 * this keeps it clear of what keys on createdAt: the 30-minute stranded close
 * and the 168-hour retention delete. A row this old also has a slow reader, so
 * an own row costs little.
 */
export const JOINABLE_ROW_AGE_MS = 10 * 60 * 1000;

const asText = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * A username inside kernel-voice text. Registration applies no pattern, so a
 * stranger's chosen text would otherwise sit inside a frame on someone else's
 * message. Same rule as refusedItemRef in cli/src/lib/content-refusal.js.
 */
export const asHandle = (value: unknown): string => (
  asText(value).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40) || 'unknown'
);

const isUserId = (value: unknown): boolean => (
  (typeof value === 'string' && value !== '') || value instanceof Types.ObjectId
);

const isAbsentOrScalar = (value: unknown): boolean => (
  value === undefined || value === null || typeof value === 'string' || typeof value === 'number'
);

/**
 * One person-or-agent message addressed to this agent. Kernel wakes reuse the
 * chat.mention type so deployed wrappers read them; they join nothing, and
 * samePlaceFilter keeps them from being joined. A context-overflow retry is a
 * row being replayed, not a new message: joined to another row it would drop
 * its own joined messages and restart its retry count. Its id fields reach
 * Mongo queries, and a caller may supply this payload, so non-scalars stay out.
 */
export const isCoalescibleMention = (type: unknown, payload: Payload | undefined): boolean => (
  (type === 'chat.mention' || type === 'thread.mention')
  && Boolean(payload?.messageId)
  && isUserId(payload?.userId)
  && isAbsentOrScalar(payload?.threadRootId)
  && typeof payload?.rawContent === 'string'
  && typeof payload?.content === 'string'
  && !payload?.triggerAuthor
  && !payload?.welcomeWake
  && !payload?.assignedTaskWake
  && !payload?.boardWake
  // A hand-off's frame is its point; joined, only its words would survive.
  && !payload?.handoffFrom
  && payload?._contextOverflowRetryCount === undefined
  && payload?.coalesced === undefined
);

/**
 * Rows in the same place as this mention: one thread, or the main channel. A
 * comment thread carries a `thread` object rather than a thread root, so it
 * matches nothing here, in either direction.
 */
export const samePlaceFilter = (payload: Payload): Record<string, unknown> => {
  const root = payload.threadRootId;
  return {
    'payload.messageId': { $exists: true },
    'payload.thread': null,
    'payload.triggerAuthor': null,
    'payload.welcomeWake': null,
    'payload.assignedTaskWake': null,
    'payload.boardWake': null,
    'payload.handoffFrom': null,
    'payload.threadRootId': typeof root === 'string' || typeof root === 'number' ? root : null,
    // An unnamed message is answered in the main channel and a mention in its own
    // thread, and only the first is passed on when nobody answers it (F842). Why
    // the agent heard an unnamed one first can differ between two messages.
    'payload.unnamed': heardItFirst(payload) ? { $in: HEARD_FIRST } : null,
  };
};

/** A reply under the agent's message that @'d someone else asked them, not it. */
export const askedSomeoneElse = (payload: Payload | undefined): boolean => Boolean(
  payload?.implicitReply && Array.isArray(payload?.mentions) && payload.mentions.length > 0,
);

/**
 * Whether a mention row's own message asked this agent something: the wrapper's
 * "a person addressed this to you" rule (answersAPerson, cli/src/commands/agent.js).
 * The agent still reads it; this only decides what it can open
 * (AgentMessageService.personAskStillOpen). An adjacent reply, which this
 * leaves out, can still open an ask while the posting turn holds its row
 * (asksOnRow there, F284).
 */
export const asksThisAgent = (payload: Payload | undefined): boolean => Boolean(payload)
  && !payload?.adjacentReply
  && !payload?.welcomeWake
  && !payload?.triggerAuthor
  && !askedSomeoneElse(payload);

export const coalescedEntry = (payload: Payload): Payload => ({
  messageId: String(payload.messageId),
  userId: String(payload.userId),
  username: payload.username,
  rawContent: payload.rawContent,
  createdAt: payload.createdAt,
  ...(payload.handoffCue ? { handoffCue: payload.handoffCue } : {}),
  // An adjacent reply is no ask, but a turn holding it is answering it (F284).
  ...(payload.adjacentReply === true ? { adjacentReply: true } : {}),
  // The flags that say so stay behind on the row this joins, so say it here.
  ...(asksThisAgent(payload) ? {} : { notAnAsk: true }),
  ...(askedSomeoneElse(payload) ? { askedSomeoneElse: true } : {}),
});

const entriesOf = (payload: Payload | undefined): Payload[] => (
  Array.isArray(payload?.coalesced) ? payload?.coalesced as Payload[] : []
);

/** Whether the row already carries this message, as its own or a joined one. */
export const carriesMessage = (payload: Payload | undefined, messageId: unknown): boolean => (
  String(payload?.messageId) === String(messageId)
  || entriesOf(payload).some((entry) => entry.messageId === String(messageId))
);

/**
 * What a row can carry besides messages, once held wakes go out as one
 * (heldWakeService). It sits in the same list so that everything that reads who
 * wrote a turn's text sees its author too.
 */
export const heldEntry = (kind: 'task' | 'question', fields: {
  userId: unknown; username: unknown; createdAt: unknown; rawContent: string; taskId?: unknown; requestId?: unknown;
}): Payload => ({ kind, ...fields, userId: String(fields.userId), notAnAsk: true });

/**
 * A joined entry whose text doesn't fit in the wake (heldWakeService). Who
 * wrote it and where stay, for everything that reads who is behind a turn. The
 * agent is told to read it, so it doesn't count as read (agentSendFreshness).
 */
export const withoutText = ({ handoffCue: _cue, ...entry }: Payload): Payload => ({ ...entry, rawContent: '', textLeftOut: true });

const utcMinute = (at: unknown): string => {
  const time = new Date(at as string | Date);
  return Number.isNaN(time.getTime()) ? '' : time.toISOString().slice(0, 16).replace('T', ' ');
};

const sentText = (times: string[]): string => {
  if (!times.length) return '';
  const [first, last] = [times[0], times[times.length - 1]];
  return first === last ? `, sent at ${first} UTC` : `, sent between ${first} and ${last} UTC`;
};

/** Names in a line about what was left out. Past this many it says how many more. */
const NAMED_LEFT_OUT = 20;
const listed = (names: string[]): string => {
  const more = names.length - NAMED_LEFT_OUT;
  return `${names.slice(0, NAMED_LEFT_OUT).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
};

/** Tells the agent what else is waiting for it, and where it can read that. */
const leftOutText = (entries: Payload[]): string[] => {
  const tasks = entries.filter((entry) => entry.kind === 'task');
  // Oldest first, so the agent knows where to read on from.
  const messages = entries.filter((entry) => !entry.kind)
    .map((entry) => ({ entry, sent: utcMinute(entry.createdAt) }))
    .sort((a, b) => a.sent.localeCompare(b.sent));
  const lines: string[] = [];
  if (messages.length) {
    const one = messages.length === 1;
    const from = listed([...new Set(messages.map(({ entry }) => `@${asHandle(entry.username)}`))]);
    lines.push(`[${messages.length} more ${one ? 'message' : 'messages'} for you here did not fit in this turn: from ${from}`
      + `${sentText(messages.map(({ sent }) => sent).filter(Boolean))}. `
      + `${one ? 'It is' : 'The first is'} message ${asText(messages[0].entry.messageId)}. Nothing else will wake you for `
      + `${one ? 'it' : 'them'}. Read the pod's messages from there on before you answer.]`);
  }
  if (tasks.length) {
    lines.push(`[${tasks.length} more ${tasks.length === 1 ? 'change' : 'changes'} on the task board did not fit in this turn: `
      + `${listed(tasks.map((entry) => asText(entry.taskId)).filter(Boolean))}. Look at the board.]`);
  }
  return lines;
};

const entryText = (entry: Payload): string => {
  if (entry.kind === 'task') return `[On the task board] ${asText(entry.rawContent)}`;
  if (entry.kind === 'question') {
    return [
      `[@${asHandle(entry.username)} asks you privately. Answer by calling commonly_respond_to_ask with requestId `
        + `${JSON.stringify(String(entry.requestId))}. Don't answer it in the pod or in your final response.]`,
      asText(entry.rawContent),
    ].join('\n');
  }
  // Absent when it is where the row's own message is.
  const thread = entry.threadRootId ? `, in the thread under message ${asHandle(String(entry.threadRootId))}` : '';
  const place = entry.threadRootId === null ? ', in the pod and not in a thread' : thread;
  return [
    `[From @${asHandle(entry.username)}, message ${asText(entry.messageId)}${place}]`,
    ...(entry.handoffCue ? [asText(entry.handoffCue)] : []),
    asText(entry.rawContent),
  ].join('\n');
};

const joinedLead = (entries: Payload[]): string => {
  if (entries.some((entry) => entry.kind)) {
    return `[${entries.length === 1 ? 'One more thing was' : `${entries.length} more things were`} waiting for you here, `
      + `so ${entries.length === 1 ? 'it is' : 'they are'} part of this turn. Look at each one on its own.]`;
  }
  return entries.length === 1
    ? '[One more message for you here arrived before this turn started, so it is part of this turn. '
      + 'Read it with the message above and answer both. It may ask something different.]'
    : `[${entries.length} more messages for you here arrived before this turn started, so they are part of `
      + 'this turn. Read them with the message above and answer all of them. They may ask different things.]';
};

/** A held wake goes out late, and the agent can't tell from its text. */
const heldFrame = (since: unknown): string => (
  `[This has waited since ${asText(since).slice(0, 16).replace('T', ' ')} UTC, because agents had woken each other too `
  + 'often here. Things may have changed since. Look at where it stands now before you act on it.]'
);

/**
 * The payload a turn reads. Joined messages render at delivery, so a row
 * holds structured entries and every delivery path shows the same text.
 * `rawContent` grows too: programs read it instead of `content` (F109), and a
 * message they cannot see would be a lost mention. A private question is read
 * from `question`.
 */
export const withCoalesced = (payload: Payload | undefined): Payload | undefined => {
  const entries = entriesOf(payload);
  if (!payload || (entries.length === 0 && !payload.heldSince)) return payload;
  const whole = entries.filter((entry) => !entry.textLeftOut);
  const joined = [
    ...(whole.length ? [joinedLead(whole), ...whole.map(entryText)] : []),
    ...leftOutText(entries.filter((entry) => entry.textLeftOut)),
  ];
  const frame = payload.heldSince ? [heldFrame(payload.heldSince)] : [];
  const shown = (text: unknown) => [...frame, asText(text), ...joined].join('\n\n');
  return {
    ...payload,
    content: shown(payload.content ?? payload.question),
    ...(typeof payload.question === 'string' ? { question: shown(payload.question) } : {}),
    ...(whole.length ? {
      rawContent: [asText(payload.rawContent ?? payload.question ?? payload.content), ...whole.map((entry) => asText(entry.rawContent))]
        .join('\n\n'),
    } : {}),
  };
};

/**
 * Whether a turn's text was written by anyone but `payload.userId`. Authority
 * follows the row's author, so a turn carrying someone else's words gets none
 * of what that author's own words would unlock.
 */
export const carriesOtherAuthors = (payload: unknown): boolean => {
  const row = payload as Payload | null | undefined;
  return entriesOf(row ?? undefined).some((entry) => entry.userId !== String(row?.userId));
};

/**
 * The inline mark on a mention that could not join: models act on the frame,
 * not on metadata. Which exit it leads with depends on who is asking. Whether a
 * reply already covers a message is a reading of both, so the kernel leaves
 * that to the model and only tells it the order things happened in.
 */
export const midTurnFrame = ({ earlier, sameAsker, username }: {
  earlier: Payload; sameAsker: boolean; username: unknown;
}): string => {
  const place = `your turn on message ${asText(earlier.messageId)} from @${asHandle(earlier.username)}`;
  // "Not in that turn's prompt", not "could not see it": a turn can read the
  // pod mid-turn and answer what it finds there (F242).
  return sameAsker
    ? `[This message reached you while ${place} was running. It was not in that turn's prompt. Check what you `
      + 'posted before you act. Do not answer twice, and do not retract or repost: if your reply covers this, '
      + 'return NO_REPLY; if this adds something, answer only that. If that turn posted nothing, answer normally.]'
    : `[@${asHandle(username)} wrote this while ${place} was running. It was not in that turn's prompt, `
      + 'and this is a different person, so answer them. Check what you posted first so you do not repeat it. '
      + 'Return NO_REPLY only if that reply already answers them.]';
};

/**
 * F242: the mark on a mention this agent has posted in the pod since. A turn
 * may have read it ahead through commonly_get_messages and answered it. The
 * kernel cannot know whether it did: the read cursor moves on the wrapper's own
 * reads too. So, like midTurnFrame, it states only the order and leaves the
 * reading to the model.
 */
export const postedSinceFrame = (): string => '[You have posted in this pod since this message was sent. '
  + 'An earlier turn may have read it and answered it already. Check what you posted before you act. '
  + 'Do not answer twice, and do not retract or repost: if your reply covers this, return NO_REPLY; '
  + 'if this adds something, answer only that. What you posted may have answered someone else: '
  + 'if nothing you posted answers this person, answer them.]';

/**
 * Whether a delivered row of a type someone waits on (PERSON_WAITING_EVENT_TYPES,
 * checked by the caller) gets the posted-since mark. Kernel wakes don't (a board change,
 * assigned work, a newcomer's welcome), and a row marked mid-turn already
 * tells the model to check what it posted.
 */
export const takesPostedSinceMark = (payload: Payload | undefined): boolean => (
  Boolean(payload?.messageId)
  && !payload?.triggerAuthor
  && !payload?.welcomeWake
  && !payload?.assignedTaskWake
  && !payload?.boardWake
  && !payload?.arrivedMidTurn
);

/**
 * When a row's newest message was sent: the row's own creation, or a joined
 * message's, whichever is later. A post before the newest one may not have
 * covered it.
 */
export const newestCarriedAt = (rowCreatedAt: unknown, payload: Payload | undefined): Date => {
  const times = [rowCreatedAt, ...entriesOf(payload).map((entry) => entry?.createdAt)]
    .map((value) => new Date(value as string | Date))
    .filter((at) => !Number.isNaN(at.getTime()))
    .map((at) => at.getTime());
  return new Date(times.length ? Math.max(...times) : Date.now());
};

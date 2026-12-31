/**
 * Wakes held over the limit on agents waking one another, and sending them on
 * (ADR-018 D6.6). agentWakeLimit decides; this file moves the rows.
 *
 * A held wake is the event that would have been queued, stored with status
 * 'held', which no driver claims. When the wait is over, or a person acts in
 * the pod, everything held for one agent goes out as one event: one row takes
 * the others in and turns 'pending', and its driver starts from it. Two things
 * go as events of their own: its owner's own tasks, which an agent on a login
 * starts on only when nobody else's words are in the event, and each comment on
 * a post. Which rows go is saved with the limit's count first, so a server that
 * stops halfway leaves something another can finish, and two servers never send
 * the same wake twice.
 */
import { Types } from 'mongoose';
import AgentAsk from '../models/AgentAsk';
import AgentEvent from '../models/AgentEvent';
import type { IAgentEvent, IHeldWake } from '../models/AgentEvent';
import Pod from '../models/Pod';
import Task from '../models/Task';
import User from '../models/User';
import { IDENTITY_COLLATION, OLDEST_FIRST, installationIdentityFilter } from './agentInstallationIdentity';
import { RELEASE_LEASE_MS, wakeLimits } from './agentWakeLimit';
import type { HeldRow, WakeKind, WakeRelease } from './agentWakeLimit';
import { identityNames, resolveAgentType } from './agentNames';
import {
  admitWake, agentSeat, clearWakeLimit, endRelease, nextRelease, privateChatsOf, seatKey, seatOfKey, sendersOpenNow,
  startRelease, unfinishedReleases,
} from './agentWakeLimitStore';
import type { Seat } from './agentWakeLimitStore';
import { asHandle, coalescedEntry, heldEntry, withoutText } from './mentionCoalesce';
import { hasInstalled } from './personActivityService';
import { boardNameOf } from './taskAssigneeService';

export { agentSeat };

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');

type Payload = Record<string, unknown>;
type Row = Pick<IAgentEvent, 'agentName' | 'instanceId' | 'podId' | 'type' | 'wokenBy' | 'held' | 'createdAt' | 'status' | 'attempts' | 'sentOnAt' | 'joined' | 'takenAt'>
  & { _id: Types.ObjectId; payload: Payload };
type Sender = {
  _id: unknown; isBot?: boolean; username?: string; displayName?: string; profilePicture?: string | null;
  botMetadata?: { agentName?: string; instanceId?: string };
};

/** Held rows read for one agent at a time. One wake takes them all; past this many, the rest go in the next one. */
export const ROWS_READ = 1000;
/** Of those, how many are checked at the same moment. */
const CHECKED_AT_ONCE = 20;
/** Rounds for one agent in one call. Each sends one wake, or sets aside the rows it read. The short limit ends it sooner. */
const MAX_ROUNDS = 20;
/**
 * Text one wake may carry, so a long wait doesn't end in a prompt no agent can
 * read. What is over it still goes with the same wake, named instead of shown.
 */
const MAX_JOINED_CHARS = 40_000;
/** What the line above each joined text takes, about. */
const ENTRY_HEAD_CHARS = 100;
/** How long a sent-on webhook row may sit unsent before the sweep sends it. */
const UNSENT_AFTER_MS = 60_000;
/** How long one server has a held row to itself. As long as a release, so whoever takes that over gets its rows too. */
const ROW_LEASE_MS = RELEASE_LEASE_MS;
/** How long a private question that was never delivered stays on record. */
const DROPPED_ASK_KEPT_MS = 24 * 60 * 60 * 1000;

/** One agent a post, task or question did not wake, for the answer to whoever caused it. */
export interface HeldFor {
  handle: string; agentName: string; instanceId: string; until: string | null; privateChat?: true;
  /** Null when the count couldn't be read, so the wake waits in case one was hit. */
  limit: 'pair' | 'pod' | null;
}
export const heldFor = (target: Seat, held: IHeldWake | undefined, handle = boardNameOf({ ...target, instanceId: target.instanceId || undefined })): HeldFor => ({
  handle,
  agentName: target.agentName.toLowerCase(),
  instanceId: target.instanceId || 'default',
  limit: held?.unread ? null : held?.limit || 'pod',
  until: held?.until && !held.stopped ? new Date(held.until).toISOString() : null,
  ...(held?.privateChat ? { privateChat: true as const } : {}),
});

export interface HeldNotice extends HeldFor { code: 'WAKE_HELD'; message: string }

/** What the agent that caused a held wake reads in the answer to its own call. It is never sent on its own. */
export const heldNotices = (held: HeldFor[] | undefined): HeldNotice[] => (held || []).map((entry) => {
  let why = 'agents have woken each other too often here';
  if (entry.privateChat) why = `you and @${entry.handle} have woken each other too often here`;
  else if (entry.limit === 'pair') why = `you have woken @${entry.handle} too often here`;
  const personWrites = entry.privateChat
    ? `your owner or @${entry.handle}'s writes to their own agent in any pod` : 'a person writes here';
  return {
    code: 'WAKE_HELD',
    ...entry,
    message: `@${entry.handle} was not woken: ${entry.limit ? why
      : 'the server couldn\'t count how often agents have woken each other here'}. This is saved, and @${entry.handle} gets it ${entry.until
      ? `after about ${entry.until.slice(11, 16)} UTC, or sooner if ${personWrites}`
      : `when ${personWrites}`}. Don't send it again.`,
  };
});

/** How long an answer waits for the wakes behind it. What was asked is stored, and they run on either way. */
const FAN_OUT_WAIT_MS = 5_000;

/**
 * The notices for a call whose wakes are still being queued. Past the deadline,
 * or if queueing failed, there are none: the call itself stands, and an error
 * here would invite a second one.
 */
export const heldNoticesFor = async (fanOut: Promise<unknown>): Promise<HeldNotice[]> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), FAN_OUT_WAIT_MS); });
  try {
    const result = await Promise.race([fanOut, deadline]) as { held?: HeldFor[] } | null | undefined;
    return heldNotices(result?.held);
  } catch {
    return []; // The caller's own catch on the fan-out has logged it.
  } finally {
    clearTimeout(timer);
  }
};

/** The same, as fields of the answer. Nothing when nobody was held. */
export const heldAnswer = async (fanOut: Promise<unknown> | undefined): Promise<{ held?: HeldNotice[]; notice?: string }> => {
  const held = fanOut ? await heldNoticesFor(fanOut) : [];
  return held.length ? { held, notice: held.map(({ message }) => message).join(' ') } : {};
};

const isComment = (row: Row): boolean => Boolean(row.payload.thread);
const isMessage = (row: Row): boolean => Boolean(row.payload.messageId) || isComment(row);

/**
 * Whether this wake may go out now, and what to store on it when it may not.
 * A limit that can't be read holds the wake: letting it through is how a loop
 * would start again, and the release job sends it on within a minute.
 */
export const holdOver = async (wake: {
  podId: unknown; id: string; from: Seat; to: Seat; kind: WakeKind;
}): Promise<IHeldWake | null> => {
  const free = wake.kind === 'free' ? { free: true } : {};
  try {
    const held = await admitWake(wake);
    if (held?.began && held.privateChat) {
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const { recordAgentDmLoopTrip } = require('./systemExchangeTriggers') as typeof import('./systemExchangeTriggers');
      recordAgentDmLoopTrip({ podId: String(wake.podId) }); // It logs its own failure.
    }
    return held && {
      limit: held.limit,
      until: held.until,
      stopped: held.stopped,
      ...free,
      ...(held.privateChat ? { privateChat: true } : {}),
    };
  } catch (err) {
    console.error('[wake-limit] unreadable, holding a wake for %s: %s', seatKey(wake.to), (err as Error).message);
    return {
      limit: 'pod', until: new Date(Date.now() + wakeLimits().firstWaitSeconds * 1000), stopped: false, unread: true, ...free,
    };
  }
};

/** The text of this message or comment as it is now, or null when it is gone. Throws when that can't be read. */
const messageText = async (payload: Payload): Promise<string | null> => {
  const comment = payload.thread as { postId?: unknown; commentId?: unknown } | null | undefined;
  if (comment?.postId) {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const Post = require('../models/Post');
    const post = await Post.findOne({ _id: String(comment.postId), 'comments._id': String(comment.commentId) }).select('comments').lean() as
      { comments: Array<{ _id: unknown; text?: string }> } | null;
    return post && String(post.comments.find(({ _id }) => String(_id) === String(comment.commentId))?.text || '');
  }
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const PGMessage = require('../models/pg/Message') as { findById: (id: string) => Promise<{ content?: string } | null> };
  const id = String(payload.messageId);
  const stored = await PGMessage.findById(id);
  if (stored) return String(stored.content || '');
  if (!/^[a-f\d]{24}$/i.test(id)) return null;
  // A message stored while Postgres was down.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const Message = require('../models/Message');
  const older = await Message.findById(id).select('content').lean() as { content?: string } | null;
  return older && String(older.content || '');
};

/** A message held so long that its copy was dropped (dropHeldText) is read again. */
const withText = async (payload: Payload): Promise<Payload> => {
  if (typeof payload.content === 'string') return payload;
  const rawContent = await messageText(payload) || '';
  return { ...payload, rawContent, content: `[From @${asHandle(payload.username)}, message ${asHandle(String(payload.messageId))}]\n${rawContent}` };
};

/**
 * The accounts behind `name:instance`, the likeliest first. The key was made
 * from the agent's token (agentSeat), which also reads the username when the
 * account's own fields leave the name or the instance out, so an account is
 * found the same way. Case is ignored, because the key has none. An older name
 * for an agent (agentNames) can have an account of its own or share the current
 * one's, so an account with exactly this name comes before one with the other.
 */
const accountsOf = async (key: string): Promise<Sender[]> => {
  const { agentName } = seatOfKey(key);
  const names = identityNames(agentName);
  const missing = { $in: [null, ''] };
  const found = await User.find({
    isBot: true,
    $or: [
      { 'botMetadata.agentName': { $in: names } },
      { 'botMetadata.agentName': missing, 'botMetadata.instanceId': agentName },
      { 'botMetadata.agentName': missing, 'botMetadata.instanceId': missing, username: { $in: names } },
    ],
  }).collation(IDENTITY_COLLATION).select('isBot username displayName profilePicture botMetadata').lean() as unknown as Sender[];
  const current = (seat: Seat): string => seatKey({ ...seat, agentName: resolveAgentType(seat.agentName) });
  const asked = current(seatOfKey(key));
  const matches = (account: Sender): boolean[] => {
    const named = agentSeat(account) || { agentName: '' };
    const stored = { agentName: String(account.botMetadata?.agentName || ''), instanceId: account.botMetadata?.instanceId };
    return [seatKey(named) === key, seatKey(stored) === key, current(named) === asked, current(stored) === asked];
  };
  const place = (account: Sender): number => matches(account).indexOf(true);
  return found.filter((account) => place(account) >= 0).sort((a, b) => place(a) - place(b));
};

export const accountOf = async (key: string): Promise<Sender | null> => (await accountsOf(key))[0] || null;

const targetOf = (row: Row): string => seatKey({ agentName: row.agentName, instanceId: row.instanceId });

/** This agent's account and row in the pod, when it is a member and installed there, running or paused. */
const hereAs = async (key: string, podId: unknown, members: Set<string>) => {
  const account = (await accountsOf(key)).find(({ _id }) => members.has(String(_id)));
  if (!account) return null;
  const { agentName, instanceId } = seatOfKey(key);
  // All its rows, because rowInPod may give an old uninstalled one that lies beside a paused one.
  const installed: Array<Array<Payload & { status: string; config?: unknown }>> = await Promise.all(identityNames(agentName)
    .map((name) => AgentInstallation.find({
      ...installationIdentityFilter(name, String(instanceId)), podId, status: { $ne: 'uninstalled' },
    }).collation(IDENTITY_COLLATION).sort(OLDEST_FIRST)));
  // identityNames has this name first, so its own row is the one that counts when there are two.
  const rows = installed.find(({ length }) => length > 0);
  return rows ? { account, install: rows.find(({ status }) => status === 'active') || rows[0] } : null;
};

/** The unfinished tasks among these, and whether this agent has one of them. */
const openTasks = async (row: Row): Promise<{ open: number; targetHasOne: boolean }> => {
  const ids = row.held?.taskIds || [];
  if (!ids.length) return { open: 0, targetHasOne: false };
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { claimHolderKey, seatHoldsClaim, seatMatchesAssignee } = require('./taskEventService') as typeof import('./taskEventService');
  const tasks = await Task.find({ podId: row.podId, taskId: { $in: ids }, status: { $ne: 'done' } })
    .select('assignee claimedBy').lean();
  const seat = { agentName: row.agentName, instanceId: row.instanceId };
  const has = await Promise.all(tasks.map(async (task) => (
    seatMatchesAssignee(seat, task.assignee) || seatHoldsClaim(seat, await claimHolderKey(task.claimedBy)))));
  return { open: tasks.length, targetHasOne: has.some(Boolean) };
};

/** The owner must approve it first. Null when it can't be put to an owner. */
type ForOwner = { ownerUserId: string | null; install: Payload; sender: Sender };
type Verdict = 'send' | 'wait' | { drop: string } | ForOwner;

/**
 * What to do with a held row now, read again from scratch. It isn't sent when
 * its target has left the pod, when the task or message it is about is
 * finished or gone, or when its sender has left, unless it is about an open
 * task its target still has. A paused agent hasn't left, so it waits. Throws
 * when something can't be read; the row then stays held.
 */
const verdictOn = async (row: Row): Promise<Verdict> => {
  const pod = await Pod.findById(row.podId).select('members').lean() as { members?: unknown[] } | null;
  const members = new Set((pod?.members || []).map(String));
  const target = await hereAs(targetOf(row), row.podId, members);
  if (!target) return { drop: 'its target left' };
  if (target.install.status !== 'active') return 'wait';
  const sender = await hereAs(String(row.wokenBy), row.podId, members);
  if (row.held?.taskIds?.length) {
    const { open, targetHasOne } = await openTasks(row);
    if (row.held.tasksOpen && !open) return { drop: 'its task is finished' };
    if (!sender && !targetHasOne) return { drop: 'its sender left' };
    return 'send';
  }
  if (!sender) return { drop: 'its sender left' };
  const isQuestion = row.type === 'agent.ask';
  if (isQuestion && !await AgentAsk.exists({ requestId: String(row.payload.requestId), status: 'open' })) return { drop: 'the question is closed' };
  if (!isQuestion && !isMessage(row)) return 'send';
  if (!isQuestion && await messageText(row.payload) === null) return { drop: 'its message was deleted' };
  if (row.payload.source === 'dm') return 'send'; // An owner's approval doesn't cover private chats.
  // The owner may have asked to approve other people's requests since. A
  // private question can't be put to an owner, here or when it is asked.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { approverFor, UNOWNED } = require('./runRequestService') as typeof import('./runRequestService');
  const approver = await approverFor(target.install, sender.account as never, String(sender.account._id));
  if (!approver) return 'send';
  return { ownerUserId: isQuestion || approver === UNOWNED ? null : approver, install: target.install, sender: sender.account };
};

/** A held question has no end of its own (agentAskService), so one that won't be delivered gets it here. */
const endQuestions = async (rows: Array<Pick<Row, 'payload'>>): Promise<void> => {
  if (!rows.length) return;
  await AgentAsk.updateMany(
    { requestId: { $in: rows.map(({ payload }) => String(payload.requestId)) }, status: 'open' },
    { $set: { status: 'expired', expiresAt: new Date(Date.now() + DROPPED_ASK_KEPT_MS) } },
  );
};

const drop = async (row: Row, why: string): Promise<void> => {
  // First: if this fails the row is still held, and the next pass tries again.
  if (row.type === 'agent.ask') await endQuestions([row]);
  const dropped = await AgentEvent.updateOne({ _id: row._id, status: 'held' }, { $set: { status: 'expired', expiredAt: new Date() } });
  if (!dropped.modifiedCount) return;
  console.log(`[wake-limit] not sent, ${why}: event=${String(row._id)} pod=${String(row.podId)} from=${row.wokenBy} to=${targetOf(row)}`);
};

/**
 * The same for held questions an uninstall is about to end itself
 * (AgentEventService.expireWaitingInPod). `asRead` finds each one only as that
 * read found it, and it is taken first: one that was written since stays held,
 * so its question stays open. `updatedAt` stays as it is, because the uninstall
 * looks for the same row again.
 */
export const endQuestionsOf = async (asRead: Array<Record<string, unknown>>): Promise<void> => {
  const takenAt = new Date();
  const taken = await Promise.all(asRead.map((row) => (
    AgentEvent.findOneAndUpdate(row, { $set: { takenAt } }, { timestamps: false }).select('payload.requestId').lean())));
  await endQuestions(taken.filter(Boolean) as unknown as Row[]);
};

/** No server has the row. One that stopped halfway has it for a minute. */
const free = (at: Date): { $or: Array<{ takenAt: null } | { takenAt: { $lte: Date } }> } => (
  { $or: [{ takenAt: null }, { takenAt: { $lte: new Date(at.getTime() - ROW_LEASE_MS) } }] });

/**
 * Puts the request to the owner instead of the agent. The row stays held until
 * the owner has it, or its sender has been told that it won't run: whoever sent
 * it was told that it is saved, and a server can stop at any point here.
 * `releaseAt`: the release that has the row already (sendRelease).
 */
const putToOwner = async (row: Row, { ownerUserId, install, sender }: ForOwner, releaseAt?: Date): Promise<void> => {
  const takenAt = new Date();
  // Taken first, so two servers can't each post a card.
  const taken = await AgentEvent.updateOne(
    { _id: row._id, status: 'held', ...(releaseAt ? { takenAt: releaseAt } : free(takenAt)) },
    { $set: { takenAt } },
  );
  if (!taken.matchedCount) return;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { alreadyPutToOwner, holdRunRequest, noteRunRequestRefused } = require('./runRequestService') as typeof import('./runRequestService');
  let settled = false;
  try {
    const payload = isMessage(row) ? await withText(row.payload) : row.payload;
    const event = {
      agentName: row.agentName, instanceId: row.instanceId, podId: String(row.podId), type: row.type, payload,
    };
    const put = ownerUserId !== null && (await alreadyPutToOwner(event) || await holdRunRequest({
      install,
      event,
      ownerUserId,
      requesterUserId: String(sender._id),
      requesterName: sender.displayName || sender.username || 'Someone',
      request: String(payload.rawContent || ''),
      threadRootId: payload.threadRootId ? String(payload.threadRootId) : null,
      again: true, // A server that stopped may have left its row without a card.
    }));
    // 'pending': the owner has another request from this sender to answer
    // first. This one waits, and gets a card of its own after it. 'no-card-yet':
    // another server is posting its card.
    if (put !== 'pending' && put !== 'no-card-yet') settled = put || await noteRunRequestRefused({ install, event, once: true });
  } finally {
    if (settled) await drop(row, 'its target\'s owner was asked, or its sender told it won\'t run');
    else await AgentEvent.updateOne({ _id: row._id, status: 'held', takenAt }, { $unset: { takenAt: 1 } });
  }
};

const staysHeld = (row: Row, err: unknown): void => (
  console.warn('[wake-limit] %s stays held: %s', String(row._id), (err as Error).message)
);
const readVerdict = async (row: Row): Promise<Verdict> => {
  try {
    return await verdictOn(row);
  } catch (err) {
    staysHeld(row, err);
    return 'wait';
  }
};

/** The ones among these that may be sent. The others are settled here, or stay held. */
const thoseToSend = async (rows: Row[], releaseAt?: Date): Promise<Set<Row>> => {
  const verdicts: Verdict[] = [];
  for (let from = 0; from < rows.length; from += CHECKED_AT_ONCE) {
    // eslint-disable-next-line no-await-in-loop -- so a long queue doesn't take every database connection
    verdicts.push(...await Promise.all(rows.slice(from, from + CHECKED_AT_ONCE).map(readVerdict)));
  }
  const send = new Set<Row>();
  for (const [index, row] of rows.entries()) {
    const verdict = verdicts[index];
    try {
      if (verdict === 'send') send.add(row);
      else if (verdict !== 'wait') {
        // In turn: two requests from one sender must not both find the owner with no card open.
        // eslint-disable-next-line no-await-in-loop
        await ('drop' in verdict ? drop(row, verdict.drop) : putToOwner(row, verdict, releaseAt));
      }
    } catch (err) {
      staysHeld(row, err);
    }
  }
  return send;
};

/**
 * Which row the others join. The first of these keeps its own type and place,
 * and the agent answers it as it would any other: a message someone wrote to
 * it, then the task board (newest first, since each board wake lists the board
 * as it was), then a private question, whose answer goes to nobody else.
 */
const rank = (row: Row): number => {
  if (isMessage(row)) return row.type === 'message.posted' ? 1 : 0;
  return row.type === 'agent.ask' ? 3 : 2;
};
const byLead = (a: Row, b: Row): number => {
  const age = a.createdAt.getTime() - b.createdAt.getTime();
  return rank(a) - rank(b) || (rank(a) === 2 ? -age : age);
};

const samePlace = (a: Payload, b: Payload): boolean => String(a.threadRootId ?? '') === String(b.threadRootId ?? '');

/** Tasks the agent's owner wrote for it (ownerTaskWakeService). */
const isOwnerTasks = (row: Row): boolean => Array.isArray(row.payload.ownerTaskIds);

/** The lead's payload with everything else in it. */
const joinedPayload = async (lead: Row, others: Row[]): Promise<Payload> => {
  const heldSince = new Date(Math.min(...[lead, ...others].map((row) => row.createdAt.getTime()))).toISOString();
  const allOf = (field: 'taskIds' | 'ownerTaskIds'): string[] => (
    [...new Set([lead, ...others].flatMap(({ payload }) => (payload[field] || []) as unknown[]).map(String))]);
  // It carries ids only, and its text is written when the agent takes it.
  if (isOwnerTasks(lead)) return { ...lead.payload, ownerTaskIds: allOf('ownerTaskIds'), heldSince };
  const seenTasks = new Set(lead.payload.taskId ? [String(lead.payload.taskId)] : []);
  const entries: Payload[] = [];
  const first = isMessage(lead) ? await withText(lead.payload) : lead.payload;
  const questionOf = (row: Row): string => String(row.payload.question || '');
  // A private question is nowhere else to be read, so its text always goes, and first.
  let room = MAX_JOINED_CHARS - String(first.content || first.question || '').length
    - others.filter((row) => row.type === 'agent.ask').reduce((sum, row) => sum + questionOf(row).length + ENTRY_HEAD_CHARS, 0);
  // Once one doesn't fit, neither does what comes after it: the agent reads on from one place.
  const fits = (text: string): boolean => {
    room = room < 0 ? room : room - text.length - ENTRY_HEAD_CHARS;
    return room >= 0;
  };
  const senders = new Map<string, Sender | null>();
  for (const row of others) {
    if (isMessage(row)) {
      // eslint-disable-next-line no-await-in-loop -- a read only when its copy is gone, and it may still fit
      const message = room < 0 ? row.payload : await withText(row.payload);
      const text = String(message.rawContent ?? message.content ?? '');
      const entry = coalescedEntry({ ...message, rawContent: text });
      entries.push({
        ...(fits(text) ? entry : withoutText(entry)),
        // Said only when it isn't the lead's place: null is the pod itself.
        ...(samePlace(row.payload, lead.payload) ? {} : { threadRootId: row.payload.threadRootId ?? null }),
      });
      continue;
    }
    const taskId = row.payload.taskId ? String(row.payload.taskId) : null;
    // An older change to a task that a newer one here already covers, unless it opens with news of its own.
    if (taskId && seenTasks.has(taskId) && !row.payload.reopened && !row.payload.unblocked) continue;
    if (taskId) seenTasks.add(taskId);
    const wokenBy = String(row.wokenBy);
    // eslint-disable-next-line no-await-in-loop -- once for each sender
    if (!senders.has(wokenBy)) senders.set(wokenBy, await accountOf(wokenBy));
    const sender = senders.get(wokenBy);
    const by = { userId: sender?._id ?? '', username: sender?.username, createdAt: row.createdAt };
    if (row.type === 'agent.ask') {
      entries.push(heldEntry('question', { ...by, rawContent: questionOf(row), requestId: row.payload.requestId }));
      continue;
    }
    const text = String(row.payload.content || '');
    const entry = heldEntry('task', { ...by, rawContent: text, taskId });
    entries.push(fits(text) ? entry : withoutText(entry));
  }
  return {
    ...first,
    // If nobody ever answers it, each of these tasks says so (unansweredTaskWake).
    ...(Array.isArray(lead.payload.taskIds) ? { taskIds: allOf('taskIds') } : {}),
    ...(entries.length ? { coalesced: entries } : {}),
    heldSince,
  };
};

/** When each of these questions ends: the time its asker allows starts as the wake that carries it goes out. */
const questionEnds = async (rows: Row[], sentOnAt: Date): Promise<Map<string, Date>> => {
  const requestIds = rows.filter((row) => row.type === 'agent.ask').map((row) => String(row.payload.requestId));
  if (!requestIds.length) return new Map();
  const asks = await AgentAsk.find({ requestId: { $in: requestIds } }).select('requestId timeoutMs').lean();
  return new Map(asks.map(({ requestId, timeoutMs }) => (
    [requestId, new Date(sentOnAt.getTime() + (timeoutMs || 24 * 60 * 60 * 1000))])));
};

/** Saved once the wake is out, so a question that is still held never ends. An answer may be in already. */
const startAskClocks = async (rows: Row[], sentOnAt: Date): Promise<void> => {
  const ends = await questionEnds(rows, sentOnAt);
  await Promise.all([...ends].map(([requestId, expiresAt]) => (
    AgentAsk.updateOne({ requestId, status: { $ne: 'expired' } }, { $set: { expiresAt, sentOnAt } }))));
};

const start = async (row: Row): Promise<void> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  await require('./agentEventService').startSentOn(row).catch((err: Error) => {
    // Pending now, so a poll or a sweep starts it.
    console.warn('[wake-limit] start failed, left pending:', err.message);
  });
};

/**
 * Sends one release: the lead takes the others in and turns pending in one
 * conditional write, which also names them, then they go. Only those named go:
 * another server may have sent this lead before one of `ids` was there. Safe to
 * run again from any point, by any server. False when the lead isn't sent.
 *
 * It takes the held rows first, and then checks them again: what was read before
 * that may have changed. A server that takes this release over takes them too,
 * the lead included, so a slow one that comes back can't send what the other has
 * put to the owner by then.
 */
const sendRelease = async (podId: string, { lead: leadId, ids, at }: WakeRelease): Promise<boolean> => {
  await AgentEvent.updateMany({ _id: { $in: ids }, status: 'held', ...free(at) }, { $set: { takenAt: at } });
  const stored = await AgentEvent.find({ _id: { $in: ids } }).select('+joined').lean() as unknown as Row[];
  const parts = ids.flatMap((id) => stored.filter((row) => String(row._id) === id));
  let lead = parts.find((row) => String(row._id) === leadId) || null;
  if (lead?.status === 'held') {
    const taken = parts.filter((row) => row.status === 'held' && row.takenAt?.getTime() === at.getTime());
    const send = await thoseToSend(taken, at);
    const held = taken.filter((row) => send.has(row));
    if (held.includes(lead)) {
      const others = held.filter((row) => row !== lead);
      const now = new Date();
      const expiresAt = (await questionEnds([lead], now)).get(String(lead.payload.requestId));
      const payload = await joinedPayload(lead, others);
      // Too slow, so what was checked may have changed: nothing goes, and the next pass checks again.
      const tooLate = Date.now() - at.getTime() >= ROW_LEASE_MS;
      // The raw collection, because Mongoose won't move createdAt. It moves so
      // that the sweeps and retention count from the wake.
      const sent = tooLate ? null : await AgentEvent.collection.findOneAndUpdate(
        { _id: lead._id, status: 'held', takenAt: at },
        {
          $set: {
            status: 'pending',
            payload: { ...payload, ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}) },
            joined: others.map((row) => row._id),
            createdAt: now,
            updatedAt: now,
            sentOnAt: now,
          },
          $unset: { takenAt: 1 },
        },
        { returnDocument: 'after', includeResultMetadata: false },
      ) as unknown as Row | null;
      // Not sent here. If another server took this over and sent it, what it joined goes here too.
      lead = sent || await AgentEvent.findById(leadId).select('+joined').lean() as unknown as Row | null;
    }
  }
  if (lead?.sentOnAt) {
    const joined = { _id: { $in: lead.joined || [] }, status: 'held' as const };
    await startAskClocks([lead, ...await AgentEvent.find({ ...joined, type: 'agent.ask' }).lean() as unknown as Row[]], lead.sentOnAt);
    // The event of a task change or a message stays on record: it's how a later
    // send of the same one knows that this agent was told (owedWakeOnce).
    await AgentEvent.updateMany(
      { ...joined, owedKeys: { $type: 'string' } } as Record<string, unknown>, { $set: { status: 'expired', expiredAt: new Date() } },
    );
    await AgentEvent.deleteMany(joined);
    if (lead.status === 'pending' && !lead.attempts) await start(lead);
  }
  // What didn't go may go with the next wake.
  await AgentEvent.updateMany({ _id: { $in: ids }, status: 'held', takenAt: at }, { $unset: { takenAt: 1 } });
  await endRelease(podId, { lead: leadId, at });
  return Boolean(lead?.sentOnAt);
};

/**
 * The oldest held rows for this agent that the limit would let out now, without
 * those already looked at. Rows that can't go are left out of the read, so a
 * full page of them never hides a newer one that can.
 */
const readHeld = async (podId: string, target: Seat, seen: Types.ObjectId[]): Promise<Row[]> => {
  const open = await sendersOpenNow(podId, target);
  if (!open) return [];
  const held = { podId, agentName: target.agentName.toLowerCase(), status: 'held' as const };
  // An instance id is matched without case, and the index has it as it was stored.
  const spellings = (await AgentEvent.distinct('instanceId', held))
    .filter((instanceId) => seatKey({ ...target, instanceId }) === seatKey(target));
  return await AgentEvent.find({
    ...held,
    instanceId: { $in: spellings },
    _id: { $nin: seen },
    wokenBy: { $nin: open.full },
    ...(open.onlyFree ? { 'held.free': true } : { $or: [{ wokenBy: { $nin: open.waiting } }, { 'held.free': true }] }),
  }).sort({ createdAt: 1 }).limit(ROWS_READ).lean() as unknown as Row[];
};

/** One wake for this agent out of what may go now, or one page of rows set aside in `seen`. False when there is nothing left to read. */
const sendOne = async (podId: string, target: Seat, seen: Types.ObjectId[]): Promise<'sent' | 'set aside' | false> => {
  const key = seatKey(target);
  const send = async (release: WakeRelease): Promise<'sent' | 'set aside'> => {
    if (await sendRelease(podId, release)) return 'sent';
    // Not again in this pass: each try counts as a wake.
    seen.push(new Types.ObjectId(release.lead));
    return 'set aside';
  };
  const unfinished = await startRelease(podId, target, []);
  if (unfinished) return send(unfinished);
  const rows = (await readHeld(podId, target, seen)).sort(byLead);
  if (!rows.length) return false;
  // An answer to a post comment goes under that post, so it can't share a turn.
  // Nor can the owner's own tasks: an agent on its owner's login takes them only
  // when the wake has nobody else's words in it.
  const alone = (row: Row): boolean => isComment(row) || isOwnerTasks(row);
  const groups = [
    rows.filter((row) => !alone(row)), rows.filter(isOwnerTasks), ...rows.filter(isComment).map((row) => [row]),
  ];
  const asLimit = (row: Row): HeldRow => ({
    id: String(row._id), pair: `${row.wokenBy}>${key}`, free: Boolean(row.held?.free),
  });
  for (const group of groups) {
    let left = group;
    const checked = new Set<string>();
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- each pass reads what the last one settled
      const next = new Set(left.length ? await nextRelease(podId, target, left.map(asLimit)) : null);
      const unchecked = left.filter((row) => next.has(String(row._id)) && !checked.has(String(row._id)));
      if (!unchecked.length) break;
      // eslint-disable-next-line no-await-in-loop
      const allowed = await thoseToSend(unchecked);
      const refused = new Set(unchecked.filter((row) => !allowed.has(row)));
      unchecked.forEach((row) => checked.add(String(row._id)));
      refused.forEach((row) => seen.push(row._id));
      left = left.filter((row) => !refused.has(row));
    }
    const ready = left.filter((row) => checked.has(String(row._id)));
    // eslint-disable-next-line no-await-in-loop
    const go = ready.length ? await startRelease(podId, target, ready.map(asLimit)) : null;
    if (go) return send(go);
  }
  rows.forEach((row) => seen.push(row._id));
  return 'set aside';
};

/** Sends on what may go now for this agent here. Never throws: what fails stays held. */
export const sendHeldWakes = async (podId: unknown, target: Seat): Promise<number> => {
  let sent = 0;
  const seen: Types.ObjectId[] = [];
  try {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- each round reads what the last one left
      const did = await sendOne(String(podId), target, seen);
      if (!did) break;
      if (did === 'sent') sent += 1;
    }
  } catch (err) {
    console.warn('[wake-limit] sending on for %s failed; the rest stay held: %s', seatKey(target), (err as Error).message);
  }
  return sent;
};

/** The agents something is held for, in one pod or in all of them. */
const waitingSeats = async (podId?: unknown): Promise<Array<Seat & { podId: string }>> => {
  const rows = await AgentEvent.aggregate([
    { $match: { status: 'held', ...(podId ? { podId: new Types.ObjectId(String(podId)) } : {}) } },
    // The index on held rows starts with podId, and is used only for a query that names it or sorts by it.
    {
      $sort: {
        podId: 1, agentName: 1, instanceId: 1, createdAt: 1,
      },
    },
    { $group: { _id: { podId: '$podId', agentName: '$agentName', instanceId: '$instanceId' } } },
  ]) as Array<{ _id: { podId: unknown; agentName: string; instanceId: string } }>;
  return rows.map(({ _id }) => ({ podId: String(_id.podId), agentName: _id.agentName, instanceId: _id.instanceId }));
};

/** The pods something is held in. */
export const podsHolding = async (): Promise<string[]> => [...new Set((await waitingSeats()).map(({ podId }) => podId))];

/** Sends on everything held in this pod that may go. For when a person has acted there. */
export const sendAllHeldIn = async (podId: unknown): Promise<void> => {
  try {
    const seats = await waitingSeats(podId);
    await Promise.all(seats.map((seat) => sendHeldWakes(podId, seat)));
  } catch (err) {
    console.warn('[wake-limit] sending on failed; the next minute tries again:', (err as Error).message);
  }
};

/**
 * A person acts in this pod, so nothing here is counted or waits any more. Call
 * it before what they did wakes anyone. If it fails, the minute's pass finds
 * what they did and clears it then.
 */
export const personActed = async (podId: unknown): Promise<void> => {
  try {
    await clearWakeLimit(podId);
  } catch (err) {
    console.warn('[wake-limit] clearing for a person failed; the next minute tries again:', (err as Error).message);
  }
};

/** What a person did, with the limit cleared before it and everything held sent on after it. */
export const whilePersonActs = async <T>(podId: unknown, act: () => Promise<T>): Promise<T> => {
  await personActed(podId);
  try {
    return await act();
  } finally {
    await sendAllHeldIn(podId);
  }
};

/**
 * A person wrote to this agent, which clears its private chats when they
 * installed it (installerWroteSince). Call it once the agent's wake is saved:
 * if this fails, or the server stops first, the minute's pass finds that wake.
 */
export const ownerWrote = async (userId: unknown, seat: Seat): Promise<void> => {
  try {
    const chats = await privateChatsOf([seatKey(seat)]);
    if (!chats.length || !await hasInstalled(userId, seat)) return;
    await Promise.all(chats.map(async ({ podId }) => {
      await clearWakeLimit(podId);
      await sendAllHeldIn(podId);
    }));
  } catch (err) {
    console.warn('[wake-limit] clearing for an owner failed; the next minute tries again:', (err as Error).message);
  }
};

/** The minute's pass: finish what another server began, then send on every wake whose wait is over. */
export const sendDueWakes = async (): Promise<number> => {
  let sent = 0;
  const seats = [
    ...(await unfinishedReleases()).map(({ podId, target }) => ({ podId, target: seatOfKey(target) })),
    ...(await waitingSeats()).map(({ podId, ...target }) => ({ podId, target })),
  ];
  for (const { podId, target } of seats) {
    // eslint-disable-next-line no-await-in-loop -- one agent at a time, so the pass stays light
    sent += await sendHeldWakes(podId, target);
  }
  return sent;
};

/**
 * This member has left the pod. If it is an agent, nothing held for it goes
 * out, not even if it comes back, and nothing it sent does either, except about
 * an open task the target still has.
 */
export const dropHeldOnLeaving = async (podId: unknown, userId: unknown): Promise<void> => {
  try {
    const seat = agentSeat(await User.findById(userId).select('isBot username botMetadata').lean() as Sender | null);
    if (!seat) return;
    const key = seatKey(seat);
    const rows = await AgentEvent.find({ podId: String(podId), status: 'held' }).lean() as unknown as Row[];
    for (const row of rows) {
      // eslint-disable-next-line no-await-in-loop -- a handful of rows
      if (targetOf(row) === key) await drop(row, 'its target left');
      // eslint-disable-next-line no-await-in-loop
      else if (row.wokenBy === key && !(await openTasks(row)).targetHasOne) await drop(row, 'its sender left');
    }
  } catch (err) {
    // Each row is checked again before it is sent.
    console.warn('[wake-limit] dropping held wakes failed:', (err as Error).message);
  }
};

/**
 * The tasks a held wake for this agent is about. The server's own reminders
 * leave these out: they aren't counted, so naming one would bring back a wake
 * the limit is holding.
 */
export const tasksHeldFor = async (podId: unknown, seat: Seat): Promise<Set<string>> => {
  const rows = await AgentEvent.find({
    podId: String(podId), agentName: seat.agentName.toLowerCase(), status: 'held',
  }).select('agentName instanceId held.taskIds').lean() as unknown as Row[];
  return new Set(rows.filter((row) => targetOf(row) === seatKey(seat)).flatMap((row) => row.held?.taskIds || []));
};

/**
 * A held message waits as long as it must, but its copy here goes when any
 * other event's would. The message itself is read again when it is sent.
 */
export const dropHeldText = async (olderThan: Date): Promise<void> => {
  await AgentEvent.updateMany(
    { status: 'held', createdAt: { $lt: olderThan }, 'payload.messageId': { $exists: true }, 'payload.content': { $exists: true } },
    { $unset: { 'payload.content': 1, 'payload.rawContent': 1 } },
  );
};

/**
 * Rows sent on that a crash left unsent, oldest first. Only a webhook needs
 * this: a poll or the in-process sweep picks up the others, so a row handed to
 * one of those (`startedAt`) isn't read. An agent that is offline would
 * otherwise fill every pass with rows that only it can take.
 */
export const unsentWakes = (): Promise<unknown[]> => AgentEvent.find({
  status: 'pending',
  deliveryMode: 'wake',
  attempts: 0,
  sentOnAt: { $lt: new Date(Date.now() - UNSENT_AFTER_MS) },
  startedAt: null,
}).sort({ sentOnAt: 1 }).limit(MAX_ROUNDS).lean() as unknown as Promise<unknown[]>;

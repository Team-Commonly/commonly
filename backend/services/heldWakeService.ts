/**
 * Wakes held over the limit on agents waking one another, and sending them on
 * (ADR-018 D6.6). agentWakeLimit decides; this file moves the rows.
 *
 * A held wake is the event that would have been queued, stored with status
 * 'held', which no driver claims. When the wait is over, or a person acts in
 * the pod, everything held for one agent goes out as one event: one row takes the others in and turns 'pending', and
 * its driver starts from it. Which rows go is saved with the limit's count
 * first, so a server that stops halfway leaves something another can finish,
 * and two servers never send the same wake twice.
 */
import { Types } from 'mongoose';
import AgentAsk from '../models/AgentAsk';
import AgentEvent from '../models/AgentEvent';
import type { IAgentEvent, IHeldWake } from '../models/AgentEvent';
import Pod from '../models/Pod';
import Task from '../models/Task';
import User from '../models/User';
import { IDENTITY_COLLATION } from './agentInstallationIdentity';
import { wakeLimits } from './agentWakeLimit';
import type { HeldRow, WakeKind } from './agentWakeLimit';
import {
  admitWake, agentSeat, clearWakeLimit, endRelease, nextRelease, privateChatsOf, seatKey, seatOfKey, sendersOpenNow,
  startRelease, unfinishedReleases,
} from './agentWakeLimitStore';
import type { Seat } from './agentWakeLimitStore';
import { asHandle, coalescedEntry, heldEntry } from './mentionCoalesce';
import { boardNameOf } from './taskAssigneeService';

export { agentSeat };

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');

type Payload = Record<string, unknown>;
type Row = Pick<IAgentEvent, 'agentName' | 'instanceId' | 'podId' | 'type' | 'wokenBy' | 'held' | 'createdAt' | 'status' | 'attempts' | 'sentOnAt'>
  & { _id: Types.ObjectId; payload: Payload };
type Sender = {
  _id: unknown; isBot?: boolean; username?: string; displayName?: string; profilePicture?: string | null;
  botMetadata?: { agentName?: string; instanceId?: string };
};

/** Held rows read for one agent at a time; the rest are read in the next round. */
const ROWS_READ = 200;
/** Rounds for one agent in one call. Each sends one wake, or sets aside the rows it read. The short limit ends it sooner. */
const MAX_ROUNDS = 20;
/** Text one wake may carry, so a long wait doesn't end in a prompt no agent can read. */
const MAX_JOINED_CHARS = 40_000;
/** How long a sent-on webhook row may sit unsent before the sweep sends it. */
const UNSENT_AFTER_MS = 60_000;
/** How long one server has to put a held request to its owner before another takes it over. */
const ASK_OWNER_LEASE_MS = 60_000;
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
  const both = entry.limit === 'pair' || entry.privateChat;
  const why = both ? `you and @${entry.handle} have woken each other too often here`
    : 'agents have woken each other too often here';
  const personWrites = entry.privateChat
    ? `your owner or @${entry.handle}'s writes to their own agent in any pod` : 'a person writes here';
  return {
    code: 'WAKE_HELD',
    ...entry,
    message: `@${entry.handle} was not woken: ${entry.limit ? why
      : 'the server couldn\'t count how often agents have woken each other here'}. This is saved, and @${entry.handle} gets it ${entry.until
      ? `at about ${entry.until.slice(11, 16)} UTC, or sooner if ${personWrites}`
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
      ...(wake.kind === 'free' ? { free: true } : {}),
      ...(held.privateChat ? { privateChat: true } : {}),
    };
  } catch (err) {
    console.error(`[wake-limit] unreadable, holding a wake for ${seatKey(wake.to)}:`, (err as Error).message);
    return {
      limit: 'pod', until: new Date(Date.now() + wakeLimits().firstWaitSeconds * 1000), stopped: false, unread: true,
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
 * The account behind `name:instance`. The key was made from the agent's token
 * (agentSeat), which also reads the username when the account's own fields
 * leave the name or the instance out, so the account is found the same way.
 * Case is ignored, because the key has none.
 */
export const accountOf = async (key: string): Promise<Sender | null> => {
  const { agentName } = seatOfKey(key);
  const missing = { $in: [null, ''] };
  const accounts = await User.find({
    isBot: true,
    $or: [
      { 'botMetadata.agentName': agentName },
      { 'botMetadata.agentName': missing, 'botMetadata.instanceId': agentName },
      { 'botMetadata.agentName': missing, 'botMetadata.instanceId': missing, username: agentName },
    ],
  }).collation(IDENTITY_COLLATION).select('isBot username displayName profilePicture botMetadata').lean() as unknown as Sender[];
  const named = (account: Sender): string => seatKey(agentSeat(account) || { agentName: '' });
  const stored = ({ botMetadata }: Sender): string => (
    seatKey({ agentName: String(botMetadata?.agentName || ''), instanceId: botMetadata?.instanceId }));
  return accounts.find((account) => named(account) === key) || accounts.find((account) => stored(account) === key) || null;
};

const targetOf = (row: Row): string => seatKey({ agentName: row.agentName, instanceId: row.instanceId });

/** This agent's row in the pod, when it is installed there, running or paused, and a member. */
const installHere = async (account: Sender | null, key: string, podId: unknown, members: Set<string>) => {
  if (!account || !members.has(String(account._id))) return null;
  const { agentName, instanceId } = seatOfKey(key);
  const install = await AgentInstallation.rowInPod(agentName, podId, String(instanceId));
  return install && install.status !== 'uninstalled' ? install : null;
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
type Verdict = 'send' | 'drop' | 'wait' | ForOwner;

/**
 * What to do with a held row now, read again from scratch. It isn't sent when
 * its target has left the pod, when the task or message it is about is
 * finished or gone, or when its sender has left, unless it is about an open
 * task its target still has. A paused agent hasn't left, so it waits. Throws
 * when something can't be read; the row then stays held.
 */
const verdictOn = async (row: Row): Promise<Verdict> => {
  const [sender, target, pod] = await Promise.all([
    accountOf(String(row.wokenBy)),
    accountOf(targetOf(row)),
    Pod.findById(row.podId).select('members').lean() as Promise<{ members?: unknown[] } | null>,
  ]);
  const members = new Set((pod?.members || []).map(String));
  const install = await installHere(target, targetOf(row), row.podId, members);
  if (!install) return 'drop';
  if (install.status !== 'active') return 'wait';
  const senderHere = await installHere(sender, String(row.wokenBy), row.podId, members);
  if (row.held?.taskIds?.length) {
    const { open, targetHasOne } = await openTasks(row);
    if (row.held.tasksOpen && !open) return 'drop';
    if (!senderHere && !targetHasOne) return 'drop';
    return 'send';
  }
  if (!senderHere || !sender) return 'drop';
  const isQuestion = row.type === 'agent.ask';
  if (isQuestion && !await AgentAsk.exists({ requestId: String(row.payload.requestId), status: 'open' })) return 'drop';
  if (!isQuestion && !isMessage(row)) return 'send';
  if (!isQuestion && await messageText(row.payload) === null) return 'drop';
  if (row.payload.source === 'dm') return 'send'; // An owner's approval doesn't cover private chats.
  // The owner may have asked to approve other people's requests since. A
  // private question can't be put to an owner, here or when it is asked.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { approverFor, UNOWNED } = require('./runRequestService') as typeof import('./runRequestService');
  const approver = await approverFor(install, sender as never, String(sender._id));
  if (!approver) return 'send';
  return { ownerUserId: isQuestion || approver === UNOWNED ? null : approver, install, sender };
};

/** A held question has no end of its own (agentAskService), so one that won't be delivered gets it here. */
const endQuestions = async (rows: Array<Pick<Row, 'payload'>>): Promise<void> => {
  if (!rows.length) return;
  await AgentAsk.updateMany(
    { requestId: { $in: rows.map(({ payload }) => String(payload.requestId)) }, status: 'open' },
    { $set: { status: 'expired', expiresAt: new Date(Date.now() + DROPPED_ASK_KEPT_MS) } },
  );
};

const drop = async (row: Row): Promise<void> => {
  const dropped = await AgentEvent.updateOne({ _id: row._id, status: 'held' }, { $set: { status: 'expired', expiredAt: new Date() } });
  if (dropped.modifiedCount && row.type === 'agent.ask') await endQuestions([row]);
};

/** The same for held rows an uninstall ended itself (AgentEventService.expireWaitingInPod). */
export const endQuestionsOf = async (rowIds: unknown[]): Promise<void> => {
  if (!rowIds.length) return;
  try {
    await endQuestions(await AgentEvent.find({ _id: { $in: rowIds }, type: 'agent.ask', status: 'expired' })
      .select('payload.requestId').lean() as unknown as Row[]);
  } catch (err) {
    console.warn('[wake-limit] closing the held questions of an uninstalled agent failed:', (err as Error).message);
  }
};

/**
 * Puts the request to the owner instead of the agent. The row stays held until
 * the owner has it, or its sender has been told that it won't run: whoever sent
 * it was told that it is saved, and a server can stop at any point here.
 */
const putToOwner = async (row: Row, { ownerUserId, install, sender }: ForOwner): Promise<void> => {
  const now = Date.now();
  // Taken first, so two servers can't each post a card.
  const taken = await AgentEvent.updateOne(
    {
      _id: row._id,
      status: 'held',
      $or: [{ askingOwnerAt: null }, { askingOwnerAt: { $lt: new Date(now - ASK_OWNER_LEASE_MS) } }],
    },
    { $set: { askingOwnerAt: new Date(now) } },
  );
  if (!taken.modifiedCount) return;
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
    }));
    // 'pending': the owner has another request from this sender to answer
    // first. This one waits, and gets a card of its own after it.
    if (put !== 'pending') settled = put || await noteRunRequestRefused({ install, event });
  } finally {
    if (settled) await drop(row);
    else await AgentEvent.updateOne({ _id: row._id, status: 'held' }, { $unset: { askingOwnerAt: 1 } });
  }
};

const staysHeld = (row: Row, err: unknown): void => (
  console.warn(`[wake-limit] ${String(row._id)} stays held:`, (err as Error).message)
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
const thoseToSend = async (rows: Row[]): Promise<Set<Row>> => {
  const verdicts = await Promise.all(rows.map(readVerdict));
  const send = new Set<Row>();
  for (const [index, row] of rows.entries()) {
    const verdict = verdicts[index];
    try {
      if (verdict === 'send') send.add(row);
      // eslint-disable-next-line no-await-in-loop
      else if (verdict === 'drop') await drop(row);
      // In turn: two requests from one sender must not both find the owner with no card open.
      // eslint-disable-next-line no-await-in-loop
      else if (verdict !== 'wait') await putToOwner(row, verdict);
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

/** The lead's payload with everything else in it. */
const joinedPayload = async (lead: Row, others: Row[]): Promise<Payload> => {
  const seenTasks = new Set(lead.payload.taskId ? [String(lead.payload.taskId)] : []);
  const entries: Payload[] = [];
  for (const row of others) {
    if (isMessage(row)) {
      // eslint-disable-next-line no-await-in-loop -- a read only when its copy is gone
      const message = await withText(row.payload);
      entries.push({
        ...coalescedEntry({ ...message, rawContent: message.rawContent ?? message.content }),
        // Said only when it isn't the lead's place: null is the pod itself.
        ...(samePlace(row.payload, lead.payload) ? {} : { threadRootId: row.payload.threadRootId ?? null }),
      });
      continue;
    }
    const taskId = row.payload.taskId ? String(row.payload.taskId) : null;
    // An older change to a task that a newer one here already covers.
    if (taskId && seenTasks.has(taskId)) continue;
    if (taskId) seenTasks.add(taskId);
    // eslint-disable-next-line no-await-in-loop -- a handful of rows
    const sender = await accountOf(String(row.wokenBy));
    const by = { userId: sender?._id ?? '', username: sender?.username, createdAt: row.createdAt };
    entries.push(row.type === 'agent.ask'
      ? heldEntry('question', { ...by, rawContent: String(row.payload.question || ''), requestId: row.payload.requestId })
      : heldEntry('task', { ...by, rawContent: String(row.payload.content || ''), taskId }));
  }
  const since = Math.min(...[lead, ...others].map((row) => row.createdAt.getTime()));
  return {
    ...(isMessage(lead) ? await withText(lead.payload) : lead.payload),
    ...(entries.length ? { coalesced: entries } : {}),
    heldSince: new Date(since).toISOString(),
  };
};

/** The time an asker allows starts when the question is delivered. */
const startAskClock = async (row: Row): Promise<string | null> => {
  const ask = await AgentAsk.findOne({ requestId: String(row.payload.requestId), status: 'open' }).select('timeoutMs').lean();
  if (!ask) return null;
  const expiresAt = new Date(Date.now() + (ask.timeoutMs || 24 * 60 * 60 * 1000));
  await AgentAsk.updateOne({ requestId: String(row.payload.requestId), status: 'open' }, { $set: { expiresAt, sentOnAt: new Date() } });
  return expiresAt.toISOString();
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
 * conditional write, then they go. Safe to run again from any point.
 */
const sendRelease = async (podId: string, { lead: leadId, ids }: { lead: string; ids: string[] }): Promise<void> => {
  const stored = await AgentEvent.find({ _id: { $in: ids } }).lean() as unknown as Row[];
  const parts = ids.flatMap((id) => stored.filter((row) => String(row._id) === id));
  const others = parts.filter((row) => row.status === 'held' && String(row._id) !== leadId);
  let lead = parts.find((row) => String(row._id) === leadId) || null;
  if (lead?.status === 'held') {
    const asks = [lead, ...others].filter((row) => row.type === 'agent.ask');
    const clocks = new Map(await Promise.all(asks.map(async (row) => [row, await startAskClock(row)] as const)));
    const payload = await joinedPayload(lead, others);
    const expiresAt = clocks.get(lead);
    const now = new Date();
    // The raw collection, because Mongoose won't move createdAt. It moves so
    // that the sweeps and retention count from the wake.
    lead = await AgentEvent.collection.findOneAndUpdate(
      { _id: lead._id, status: 'held' },
      {
        $set: {
          status: 'pending', payload: { ...payload, ...(expiresAt ? { expiresAt } : {}) }, createdAt: now, updatedAt: now, sentOnAt: now,
        },
      },
      { returnDocument: 'after', includeResultMetadata: false },
    ) as unknown as Row | null;
  }
  if (lead?.sentOnAt) {
    await AgentEvent.deleteMany({ _id: { $in: others.map((row) => row._id) }, status: 'held' });
    if (lead.status === 'pending' && !lead.attempts) await start(lead);
  }
  await endRelease(podId, leadId);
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
  const unfinished = await startRelease(podId, target, []);
  if (unfinished) {
    await sendRelease(podId, unfinished);
    return 'sent';
  }
  const rows = (await readHeld(podId, target, seen)).sort(byLead);
  if (!rows.length) return false;
  // An answer to a post comment goes under that post, so it can't share a turn.
  const groups = [rows.filter((row) => !isComment(row)), ...rows.filter(isComment).map((row) => [row])];
  const asLimit = (row: Row): HeldRow => ({
    id: String(row._id), pair: `${row.wokenBy}>${key}`, free: Boolean(row.held?.free),
  });
  for (const group of groups) {
    let left = group;
    const checked = new Set<string>();
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- each pass reads what the last one settled
      const next = left.length ? await nextRelease(podId, target, left.map(asLimit)) : null;
      const unchecked = left.filter((row) => next?.includes(String(row._id)) && !checked.has(String(row._id)));
      if (!unchecked.length) break;
      // eslint-disable-next-line no-await-in-loop
      const send = await thoseToSend(unchecked);
      const refused = new Set(unchecked.filter((row) => !send.has(row)));
      unchecked.forEach((row) => checked.add(String(row._id)));
      refused.forEach((row) => seen.push(row._id));
      left = left.filter((row) => !refused.has(row));
    }
    let chars = 0;
    const ready = left.filter((row) => checked.has(String(row._id))).filter((row, index) => {
      chars += String(row.payload.content || row.payload.question || '').length;
      return index === 0 || chars <= MAX_JOINED_CHARS;
    });
    // eslint-disable-next-line no-await-in-loop
    const go = ready.length ? await startRelease(podId, target, ready.map(asLimit)) : null;
    if (go) {
      // eslint-disable-next-line no-await-in-loop
      await sendRelease(podId, go);
      return 'sent';
    }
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
    console.warn(`[wake-limit] sending on for ${seatKey(target)} failed; the rest stay held:`, (err as Error).message);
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

/**
 * What a person's act has still to clear, because a read or write failed. It is
 * tried again at once when the held wakes are sent on, and then every minute,
 * so that nobody has to act twice.
 */
const owed = new Map<string, () => Promise<void>>();
const clearNow = async (key: string, clear: () => Promise<void>): Promise<void> => {
  owed.delete(key);
  try {
    await clear();
  } catch (err) {
    owed.set(key, clear);
    console.warn('[wake-limit] clearing for a person failed; the next minute tries again:', (err as Error).message);
  }
};
export const clearOwed = async (): Promise<void> => {
  // eslint-disable-next-line no-await-in-loop -- almost always empty
  for (const [key, clear] of [...owed]) await clearNow(key, clear);
};

/** Sends on everything held in this pod that may go. For when a person has acted there. */
export const sendAllHeldIn = async (podId: unknown): Promise<void> => {
  const clear = owed.get(String(podId));
  if (clear) await clearNow(String(podId), clear);
  try {
    const seats = await waitingSeats(podId);
    await Promise.all(seats.map((seat) => sendHeldWakes(podId, seat)));
  } catch (err) {
    console.warn('[wake-limit] sending on failed; the next minute tries again:', (err as Error).message);
  }
};

/** A person acts in this pod, so nothing here is counted or waits any more. Call it before what they did wakes anyone. */
export const personActed = (podId: unknown): Promise<void> => clearNow(String(podId), () => clearWakeLimit(podId));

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
 * A person wrote to this agent. No person can write in a private chat between
 * two agents, so there it counts when someone writes to an agent they
 * installed, in any pod, and that agent is one of the two.
 */
export const ownerWrote = (userId: unknown, seat: Seat): Promise<void> => clearNow(`${String(userId)} ${seatKey(seat)}`, async () => {
  const chats = await privateChatsOf([seatKey(seat)]);
  if (!chats.length) return;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { ownsRuntimeIdentity } = require('./runtimeIdentityOwnership') as typeof import('./runtimeIdentityOwnership');
  const ownership = await ownsRuntimeIdentity(userId, seat.agentName.toLowerCase(), String(seat.instanceId || 'default'));
  // Anyone who installed it counts: an agent several people share has no sole
  // owner, and its private chats would otherwise wait for good.
  if (!ownership.owned && ownership.failure === 'owner_installation_missing') return;
  await Promise.all(chats.map(({ podId }) => whilePersonActs(podId, async () => undefined)));
});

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
      if (targetOf(row) === key || (row.wokenBy === key && !(await openTasks(row)).targetHasOne)) await drop(row);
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

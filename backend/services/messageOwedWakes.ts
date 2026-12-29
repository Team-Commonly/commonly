/**
 * F856: a chat message and the wake it owes its pod's agents survive a crash
 * together.
 *
 * The statement that stores a message stores what it owes (`owesWake`,
 * models/pg/Message.ts). The sender then wakes the agents, and `sendDueMessageWakes`
 * sends what is still owed a minute later: the server stopped in between, or an
 * agent couldn't be woken. Each event carries the message's key, and one event per
 * agent may carry it, so an agent that has its wake isn't woken again.
 *
 * The same rules as a task change's wake (taskOwedWakes.ts, F846), over a table
 * because the message is in PostgreSQL. Without PostgreSQL there is nowhere to owe
 * a wake, and each is sent once, as before.
 */
import type { MessageWakeHow } from '../models/pg/Message';
import {
  changeHow, findDueWakes, settleWake, takeTry, type OwedMessageWake,
} from '../repositories/messageOwedWakeRepository';
import type { HeldFor } from './heldWakeService';
import { messageWakeKey, NOT_TOLD_YET, type OwedSend } from './owedWakeOnce';

/* The services below are required when used: they post messages themselves. */
/* eslint-disable global-require, @typescript-eslint/no-require-imports */

type PersonMessage = Parameters<typeof import('./messageAgentDeliveryService')['deliverMessageToAgents']>[0];
interface AgentPost {
  podId: string;
  message: unknown;
  userId: unknown;
  username?: string;
}

const BATCH = 100;
const MINUTE_MS = 60 * 1000;
const LONGEST_WAIT_MINUTES = 60;
// The waits double from 1 to 60 minutes, so the 30th try comes a day after the
// first. Tries are counted, not hours: a server that was off for a weekend still
// sends what it owes.
const GIVE_UP_AFTER_TRIES = 30;

const idOf = (message: unknown): string => {
  const { id, _id } = (message || {}) as { id?: unknown; _id?: unknown };
  return String(id ?? _id ?? '');
};

/**
 * Wake a saved message's agents, and stop owing it once every one has its wake.
 * `send` answers whether they all have. Never rejects: the message is saved, and
 * a wake that fails here is still owed.
 */
export const payOwedWake = async (
  message: unknown, again: boolean, send: (owed: OwedSend) => Promise<boolean>,
): Promise<boolean> => {
  const messageId = idOf(message);
  let allTold = false;
  try {
    allTold = await send({ key: messageWakeKey(messageId), ...(again ? { again } : {}) });
    if (allTold) await settleWake(messageId);
  } catch (err) {
    console.warn(`[message-wake] message ${messageId} not sent yet:`, (err as Error).message);
  }
  return allTold;
};

/**
 * Wake the agents a person's saved message is for. Answers with the message as
 * `deliverMessageToAgents` does, and with `deliveryNotice` while an agent is still
 * to be told.
 */
export const wakeForPerson = async (options: PersonMessage, again = false): Promise<Record<string, unknown>> => {
  const { deliverMessageToAgents } = require('./messageAgentDeliveryService') as typeof import('./messageAgentDeliveryService');
  const { message, onlyExplicitMentions, suppressImplicitReplyTarget } = options;
  if (!process.env.PG_HOST) return await deliverMessageToAgents(options) as Record<string, unknown>;
  let delivered = message as Record<string, unknown>;
  const allTold = await payOwedWake(message, again, async (owed) => {
    // Part of this message is already answered, so a resend must leave it out too.
    if (onlyExplicitMentions && !again) {
      await changeHow(idOf(message), {
        by: 'person', onlyExplicitMentions, ...(suppressImplicitReplyTarget ? { suppressImplicitReplyTarget } : {}),
      });
    }
    delivered = await deliverMessageToAgents({ ...options, owed }) as Record<string, unknown>;
    return !delivered?.deliveryNotice;
  });
  return allTold ? delivered : { ...delivered, deliveryNotice: NOT_TOLD_YET };
};

/**
 * Wake the agents an agent's saved post names, or its DM peer. `held` are those
 * the wake limit holds, for the answer to the post (heldNoticesFor). Never rejects.
 */
export const wakeForAgentPost = async (
  post: AgentPost, again = false,
): Promise<{ allTold: boolean; held?: HeldFor[] }> => {
  const { enqueueAgentPost } = require('./agentMentionService') as {
    enqueueAgentPost: (
      options: AgentPost & { owed?: OwedSend },
    ) => Promise<{ incomplete?: boolean; held?: HeldFor[] } | undefined>;
  };
  let held: HeldFor[] | undefined;
  if (process.env.PG_HOST) {
    const allTold = await payOwedWake(post.message, again, async (owed) => {
      const sent = await enqueueAgentPost({ ...post, owed });
      held = sent?.held;
      return !sent?.incomplete;
    });
    return { allTold, held };
  }
  try {
    held = (await enqueueAgentPost(post))?.held;
  } catch (err) {
    console.warn('[message-wake] agent post fan-out failed:', (err as Error).message);
  }
  return { allTold: true, held };
};

type SavedMessage = PersonMessage['message'] & {
  pod_id: string; user_id: string; username?: string; profile_picture?: string; is_bot?: boolean;
  reply_to_message_id?: string | number | null; thread_root_id?: string | number | null;
};

/** Send one owed wake again. True once nothing more is owed. */
const sendAgain = async (messageId: string, how: MessageWakeHow, message: SavedMessage | null): Promise<boolean> => {
  const Pod = require('../models/Pod');
  const User = require('../models/User');
  const pod = message && await Pod.findById(message.pod_id).select('type').lean() as { type?: string } | null;
  // Deleting a message takes its row with it, and a pod's messages can go last.
  if (!message || !pod) {
    await settleWake(messageId);
    return true;
  }
  const author = await User.findById(message.user_id).select('username').lean() as { username?: string } | null;
  const podId = String(message.pod_id);
  const userId = String(message.user_id);
  const username = author?.username || message.username;
  if (how.by === 'agent') return (await wakeForAgentPost({ podId, message, userId, username }, true)).allTold;
  if (how.decisionId) {
    const { tellSavedAnswer } = require('./decisionRequestService') as typeof import('./decisionRequestService');
    const told = await tellSavedAnswer({ decisionId: how.decisionId, message, podType: pod.type });
    if (told !== null) return told;
  }
  const delivered = await wakeForPerson({
    podId,
    podType: pod.type,
    message,
    userId,
    requestUser: { username },
    replyToMessageId: message.reply_to_message_id ? String(message.reply_to_message_id) : null,
    onlyExplicitMentions: how.onlyExplicitMentions,
    suppressImplicitReplyTarget: how.suppressImplicitReplyTarget,
  }, true);
  return !delivered.deliveryNotice;
};

/** Stop trying, and say so beside the message. The line wakes nobody. */
const giveUp = async (wake: OwedMessageWake, message: SavedMessage): Promise<void> => {
  const { emitWakeGaveUpLine } = require('./systemActionLineService') as typeof import('./systemActionLineService');
  const ended = await emitWakeGaveUpLine({
    podId: String(message.pod_id),
    actorUserId: String(message.user_id),
    actorUsername: message.username || 'Unknown',
    actorAvatarUrl: message.profile_picture || null,
    actorIsBot: message.is_bot === true,
    messageId: wake.messageId,
    threadRootId: message.thread_root_id ?? null,
  });
  if (!ended) return;
  console.error(
    `[message-wake] gave up on message ${wake.messageId} in pod ${String(message.pod_id)} `
    + `after ${wake.tries + 1} tries; owed since ${wake.owedSince.toISOString()}`,
  );
};

/** Send the wakes whose first send didn't finish. Safe to run in two processes at once. */
export const sendDueMessageWakes = async (now = new Date()): Promise<void> => {
  const PGMessage = require('../models/pg/Message') as { findById: (id: string) => Promise<SavedMessage | null> };
  for (const wake of await findDueWakes(now, BATCH)) {
    const wait = Math.min(2 ** wake.tries, LONGEST_WAIT_MINUTES) * MINUTE_MS;
    try {
      // Whoever moves `tries` on sends it. The wait starts first, so one that
      // stops the server or never finishes comes back later, not at once.
      // eslint-disable-next-line no-await-in-loop
      if (!await takeTry(wake.messageId, wake.tries, new Date(now.getTime() + wait))) continue;
      // eslint-disable-next-line no-await-in-loop
      const message = await PGMessage.findById(wake.messageId);
      // A try that throws is one more that failed.
      // eslint-disable-next-line no-await-in-loop
      const sent = await sendAgain(wake.messageId, wake.how, message).catch((err: Error) => {
        console.warn(`[message-wake] message ${wake.messageId} not sent yet:`, err.message);
        return false;
      });
      if (sent) continue;
      // Only a try that just failed drops a wake, so none is lost untried.
      // eslint-disable-next-line no-await-in-loop
      if (message && wake.tries + 1 >= GIVE_UP_AFTER_TRIES) await giveUp(wake, message);
    } catch (err) {
      // One message that can't be read must not keep the others waiting.
      console.warn(`[message-wake] message ${wake.messageId} not sent yet:`, (err as Error).message);
    }
  }
};

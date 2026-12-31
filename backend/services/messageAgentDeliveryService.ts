import { reopenIfClosed } from './agentRoomCloseService';
import { heldNotices } from './heldWakeService';
import { NOT_TOLD_YET, type DeliveryNotice, type OwedSend } from './owedWakeOnce';

// eslint-disable-next-line global-require
const AgentMentionService = require('./agentMentionService');
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const { findNonMemberMentionNotices } = require('./mentionNonMemberNoticeService');

interface MessageForAgentDelivery {
  content?: string;
  userId?: { username?: string } | string;
  username?: string;
  user?: { username?: string };
}

interface DeliveryOptions<T extends MessageForAgentDelivery> {
  podId: string;
  podType: unknown;
  message: T;
  userId: string;
  requestUser?: { username?: string };
  // Undefined means this endpoint has no reply-edge field (the legacy PG
  // route). Null is meaningful: the primary route explicitly sends it for a
  // root post, preserving the existing enqueueMentions call shape.
  replyToMessageId?: string | null;
  // A typed domain event can own a reply's return turn. Preserve every other
  // delivery behavior (including explicit @mentions) while preventing the
  // generic reply-edge event from waking that same agent a second time.
  suppressImplicitReply?: boolean;
  suppressImplicitReplyTarget?: { agentName: string; instanceId?: string };
  onlyExplicitMentions?: boolean;
  // F856: the message is stored with the wake it owes, and the scheduler sends
  // again what fails here (messageOwedWakes).
  owed?: OwedSend;
}

interface AgentDelivery {
  enqueued: number;
  implicit: string[];
  agentsInPod: number;
  woken: number;
  // Who was woken, so the client can name an agent that was not.
  wokenAgents: string[];
  // F842: it names only people here, so no agent starting is what was asked for.
  forPeople?: true;
}

type DeliveredMessage<T> = T | (T & {
  mentionNotices?: unknown[]; agentDelivery?: AgentDelivery; deliveryNotice?: DeliveryNotice;
});

const senderNotices = async (podId: string, message: { content?: string }, userId?: string): Promise<unknown[]> => {
  try {
    return await findNonMemberMentionNotices(podId, message.content || '', userId);
  } catch (error) {
    // The message is already stored. Advisory feedback cannot turn a send
    // into an apparent failure and tempt the caller to post it again.
    console.warn('[messageAgentDelivery] mention notice lookup failed:', (error as Error).message);
    return [];
  }
};

// The persisted message is the authoritative sender frame. Request auth can
// have only an id (JWT) while either PG or Mongo may have joined the author.
// Keep the historical precedence stable across both create routes.
export const authorUsername = (
  message: MessageForAgentDelivery | null | undefined,
  requestUser?: { username?: string },
): string | undefined => {
  const joinedAuthor = message?.userId;
  return requestUser?.username
    || (joinedAuthor && typeof joinedAuthor === 'object' ? joinedAuthor.username : undefined)
    || message?.username
    || message?.user?.username;
};

// Both user-message controllers persist first, then deliver the same message
// to either the automatic DM route or the explicit-mention route. Centralizing
// this seam keeps the response metadata and sender identity in lockstep while
// leaving route-specific write semantics (including reply edges) at the edge.
export const deliverMessageToAgents = async <T extends MessageForAgentDelivery>({
  podId,
  podType,
  message,
  userId,
  requestUser,
  replyToMessageId,
  suppressImplicitReply = false,
  suppressImplicitReplyTarget,
  onlyExplicitMentions = false,
  owed,
}: DeliveryOptions<T>): Promise<DeliveredMessage<T>> => {
  const username = authorUsername(message, requestUser);
  // F307: the person writing reopens a direct message they closed.
  if (podType === 'agent-room') await reopenIfClosed(podId);
  const mentionNotices = await senderNotices(podId, message, userId ? String(userId) : undefined);

  if (AgentMentionService.isAutoRoutedDmPod(podType)) {
    if (suppressImplicitReply) return mentionNotices.length ? { ...message, mentionNotices } : message;
    const sent = await AgentMentionService.enqueueDmEvent({
      podId, message, userId, username, ...(owed ? { owed } : {}),
    });
    const notices = [...mentionNotices, ...heldNotices(sent?.held)];
    return notices.length ? { ...message, mentionNotices: notices } : message;
  }

  const mentionOptions = {
    podId,
    message,
    userId,
    username,
    ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
    ...(suppressImplicitReply ? { suppressImplicitReply: true } : {}),
    ...(suppressImplicitReplyTarget ? { suppressImplicitReplyTarget } : {}),
    ...(onlyExplicitMentions ? { onlyExplicitMentions: true } : {}),
    ...(owed ? { owed } : {}),
  };
  const mentionResult = await AgentMentionService.enqueueMentions(mentionOptions);
  // F757: a handle that reached no agent because its labels couldn't be read.
  // The sender can send it again, unless the server does (F856); a handle already
  // noticed above keeps that notice, one per handle.
  const noticed = new Set(mentionNotices.map((notice) => String((notice as { handle?: string }).handle)));
  const undeliveredNotices = ((owed ? [] : mentionResult.undelivered || []) as string[])
    .filter((handle) => !noticed.has(handle))
    .map((handle) => ({
      code: 'MENTION_UNDELIVERED' as const,
      handle,
      message: `${handle} didn't get this message. Send it again in a moment.`,
    }));
  // An agent posting with a user token over the wake limit. A person's message is never held.
  const notices = [...mentionNotices, ...undeliveredNotices, ...heldNotices(mentionResult.held)];
  let agentsInPod = 0;
  try {
    agentsInPod = await AgentInstallation.countDocuments({ podId, status: 'active' });
  } catch (countErr) {
    // Delivery metadata is advisory UI feedback. A count failure must never
    // turn an already-persisted message into a failed send.
    console.warn('[messageAgentDelivery] active-agent delivery count failed:', (countErr as Error).message);
  }

  return {
    ...message,
    ...(notices.length ? { mentionNotices: notices } : {}),
    ...(mentionResult.incomplete ? { deliveryNotice: NOT_TOLD_YET } : {}),
    agentDelivery: {
      enqueued: mentionResult.enqueued.length,
      implicit: mentionResult.implicit || [],
      agentsInPod,
      woken: mentionResult.woken?.length ?? 0,
      wokenAgents: mentionResult.woken || [],
      ...(mentionResult.forPeople ? { forPeople: true as const } : {}),
    },
  };
};

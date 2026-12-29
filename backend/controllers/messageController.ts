import type { Request, Response } from 'express';
import { deletedMessages, listPodMessages } from '../repositories/messageRepository';
import { isDeletedMessage } from '../services/deletedMessage';
import { platformAuthoredKind } from '../services/platformAuthoredMessage';
import { refuseIfPodClosed, PodClosedError } from '../services/podWriteFence';
import { deleteMessageByHand, type DeletableMessage } from '../services/messageDeletionService';
import { previewFiles } from '../services/messageFileService';

// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const MongoMessage = require('../models/Message');
// eslint-disable-next-line global-require
const PGMessage = require('../models/pg/Message');
// eslint-disable-next-line global-require
const PGPod = require('../models/pg/Pod');
// eslint-disable-next-line global-require
const { deliverMessageToAgents } = require('../services/messageAgentDeliveryService');
const DMService = require('../services/dmService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { markPodOpened, markStartPicked } = require('../services/onboardingMarks');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { gateWelcomeHostedActions } = require('../services/welcomeHostedStart');
// eslint-disable-next-line global-require
const { syncPodFromMongo } = require('../services/pgPodSyncService');
// The shared dualAuth write gate (reactions, thread follows). Not copied here.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {
  getCallerId, callerHasPodWriteAccess, agentHoldsActiveInstallationInPod,
} = require('../services/podWriteAccessService');

interface AuthRequest extends Request {
  userId?: string;
  user?: { id: string; username?: string };
}

interface NormalizedMessage {
  legacy_mongo_id?: string;
  id: string;
  pod_id: string;
  user_id: string;
  // PG normalizes its joined author onto userId; the Mongo fallback keeps the
  // historical user shape below. Agent wake author resolution must accept both
  // stores so a JWT-posted human message never becomes "raised by unknown".
  userId?: { username?: string } | string;
  username?: string;
  content: string;
  message_type: string;
  author_kind?: 'kernel' | null;
  // ADR-020 D3: structured card payload — must survive the Mongo fallback's
  // whitelist or cards silently vanish on that path.
  payload?: unknown;
  created_at: unknown;
  updated_at: unknown;
  user?: { username: string; profile_picture?: string };
}

const normalizeMongo = (m: Record<string, unknown>): NormalizedMessage => {
  // When .populate('userId') ran, m.userId is a populated User document. Calling
  // .toString() on a Mongoose document returns util.inspect output
  // ("{\n  _id: new ObjectId(\"...\"),\n  username: '...'\n}"), which then leaks
  // into the user_id field of the response. Pull just the _id when populated.
  const rawUserId = m.userId as { _id?: { toString(): string }; toString(): string; username?: string; profilePicture?: string } | string | null | undefined;
  const idSource = rawUserId && typeof rawUserId === 'object' && rawUserId._id ? rawUserId._id : rawUserId;
  const populatedUsername = (typeof rawUserId === 'object' && rawUserId) ? rawUserId.username : undefined;
  const populatedProfilePicture = (typeof rawUserId === 'object' && rawUserId) ? rawUserId.profilePicture : undefined;
  return {
    id: (m._id as { toString(): string }).toString(),
    pod_id: (m.podId as { toString(): string }).toString(),
    user_id: idSource ? (idSource as { toString(): string }).toString() : '',
    content: m.content as string,
    message_type: (m.messageType as string) || 'text',
    author_kind: m.authorKind === 'kernel' || m.author_kind === 'kernel' ? 'kernel' : null,
    ...(m.payload != null ? { payload: m.payload } : {}),
    created_at: m.createdAt,
    updated_at: m.updatedAt,
    user: populatedUsername
      ? {
          username: populatedUsername,
          profile_picture: populatedProfilePicture,
        }
      : undefined,
  };
};

type ReadablePod = { members: Array<{ toString(): string }>; type?: string; createdBy?: unknown };

/** The pod and the person reading it, or null once the refusal has been sent. */
const findReadablePod = async (
  podId: string, req: AuthRequest, res: Response,
): Promise<{ pod: ReadablePod; userId: string } | null> => {
  const pod = await Pod.findById(podId) as ReadablePod | null;
  if (!pod) {
    res.status(404).json({ msg: 'Pod not found' });
    return null;
  }

  const userId = req.userId || req.user?.id;
  if (!userId) {
    res.status(401).json({ msg: 'User authentication failed' });
    return null;
  }

  // Read-access via §3.7: members always allowed; agent-dm pods are
  // also viewable by anyone sharing a pod with either bot member, so
  // humans can read the agent ↔ agent conversations happening between
  // their team's agents without being formally added to the bot DM.
  if (!(await DMService.canViewPod(userId, pod))) {
    res.status(401).json({ msg: 'Not authorized to view messages in this pod' });
    return null;
  }
  return { pod, userId };
};

exports.getMessages = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { podId } = req.params;
    let { before } = req.query as { before?: string };
    // Legacy Mongo rows can still supply an extended-year cursor. Refuse it
    // before PG errors and the whole request falls back to Mongo.
    if (before !== undefined) {
      // Date.parse normalizes February 30 and accepts six-digit signed
      // years that PG rejects. Validate calendar fields before parsing.
      const match = typeof before === 'string'
        ? /^(\d{4})-(\d{2})-(\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(before)
        : null;
      const year = Number(match?.[1]);
      const month = Number(match?.[2]);
      const day = Number(match?.[3]);
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      const cursor = match ? new Date(before) : null;
      if (!cursor || !Number.isFinite(cursor.getTime()) || year < 1
        || month < 1 || month > 12 || day < 1 || day > days[month - 1]
        || cursor.getUTCFullYear() < 1 || cursor.getUTCFullYear() > 9999) {
        res.status(400).json({ msg: 'before must be a valid ISO date or timestamp with a year from 0001 to 9999' });
        return;
      }
      // Send one portable representation to PG, including for offset inputs.
      before = cursor.toISOString();
    }

    // Clamp the page size [1, 200]. Unbounded `limit` let a caller ask for
    // millions of rows → OOM (both the PG and Mongo read paths below). Mirrors
    // the postController.getPosts clamp pattern.
    const limit = Math.min(200, Math.max(1, parseInt(String((req.query as { limit?: string }).limit ?? 50), 10) || 50));

    if (!podId) {
      res.status(400).json({ msg: 'Pod ID is required' });
      return;
    }

    const readable = await findReadablePod(podId, req, res);
    if (!readable) return;
    const { pod, userId } = readable;

    // First page of a pod the person created: their first look at their own
    // workspace. Write-once, fire-and-forget (services/onboardingMarks.ts).
    if (!before) markPodOpened(userId, pod);

    const messages = await listPodMessages(podId, { limit, before });
    // Sprint B5: attach reactions per message in one batched query
    // (MessageReaction.listForMessages aggregates by GROUP BY).
    // Falls through to `messages` unchanged on any reaction lookup error.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      const MessageReaction = require('../models/pg/MessageReaction').default;
      // Keyed by the PG row id: a reconciled message's client `id` is its
      // Mongo id, which reaction rows do not know.
      const ids = messages.map((m) => m.pgId).filter(Boolean);
      if (ids.length > 0) {
        const reactionsMap = await MessageReaction.listForMessages(ids, String(userId));
        // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
        const { decorateReactionMap } = require('../services/reactionAttributionService');
        const decorated = await decorateReactionMap(reactionsMap);
        for (const m of messages) {
          m.reactions = decorated.get(String(m.pgId || '')) || [];
        }
      }
    } catch (rxnErr) {
      // Non-fatal: reactions are a render enhancement.
      // eslint-disable-next-line no-console
      console.warn('[messages] reaction enrichment skipped:', (rxnErr as Error).message);
    }
    res.json(await gateWelcomeHostedActions(messages, podId, userId));
  } catch (err) {
    const e = err as { message?: string; kind?: string };
    console.error('Error in getMessages:', e.message);
    if (e.kind === 'ObjectId') {
      res.status(404).json({ error: 'Pod not found' });
      return;
    }
    res.status(500).json({ error: 'Server Error' });
  }
};

/** As many as the app keeps in one call: what an offline page holds is asked about in pieces. */
const MAX_DELETED_IDS = 500;

/**
 * POST /api/messages/:podId/deleted: which of the messages a page holds were deleted
 * while it was offline and heard no `messageDeleted`. Open to whoever can read the pod.
 */
exports.getDeletedMessages = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { ids } = (req.body || {}) as { ids?: unknown };
    if (!Array.isArray(ids) || ids.length > MAX_DELETED_IDS) {
      res.status(400).json({ msg: `ids must be a list of at most ${MAX_DELETED_IDS} message ids` });
      return;
    }
    const { podId } = req.params;
    if (!(await findReadablePod(podId, req, res))) return;
    res.json({ deleted: await deletedMessages(podId, ids.filter((id): id is string => typeof id === 'string')) });
  } catch (err) {
    const e = err as { message?: string; kind?: string; code?: string };
    if (e.code === 'MESSAGE_STORE_UNAVAILABLE') {
      res.status(503).json({
        error: 'Messages are temporarily unavailable. Please try again shortly.',
        code: 'MESSAGE_STORE_UNAVAILABLE',
      });
      return;
    }
    console.error('Error in getDeletedMessages:', e.message);
    if (e.kind === 'ObjectId') {
      res.status(404).json({ error: 'Pod not found' });
      return;
    }
    res.status(500).json({ error: 'Server Error' });
  }
};

exports.createMessage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { podId } = req.params;
    const { content, text, attachments, replyToMessageId, threadRootId } = req.body as {
      content?: string;
      text?: string;
      attachments?: unknown[];
      replyToMessageId?: string;
      // @ux-lead 56879: an ordinary in-thread post carries NO reply edge and
      // names its root directly, so joining a thread never addresses the
      // root's author.
      threadRootId?: string | number;
    };

    if (!podId) {
      res.status(400).json({ msg: 'Pod ID is required' });
      return;
    }

    const messageContent = content || text;
    if (!messageContent && (!attachments || attachments.length === 0)) {
      res.status(400).json({ msg: 'Message text or attachments are required' });
      return;
    }

    const pod = await Pod.findById(podId) as {
      members: Array<{ toString(): string }>;
      type?: string;
      createdBy?: { toString(): string };
      firstTaskOnboarding?: { stage?: string; agentName?: string; instanceId?: string };
    } | null;
    if (!pod) {
      res.status(404).json({ msg: 'Pod not found' });
      return;
    }

    const userId = req.userId || req.user?.id;
    if (!userId) {
      res.status(401).json({ msg: 'User authentication failed' });
      return;
    }

    const userIdStr = userId.toString();
    const isUserMember = pod.members.some((memberId) => memberId.toString() === userIdStr);
    if (!isUserMember) {
      // agent-dm pods are intentionally write-restricted to formal
      // members. Read access fans out per §3.7 (canViewPod), but
      // posting does NOT — the agent ↔ agent space stays clean and
      // humans intervene via the team pod they share with the agents.
      // This pairs with the bot-loop guard in agentMentionService:
      // once N consecutive bot turns trip, the conversation stops
      // until a human pulls one of the agents back via @mention in
      // a co-pod, where the autoJoin path resumes flow.
      res.status(401).json({ msg: 'Not authorized to post in this pod' });
      return;
    }

    let message: NormalizedMessage;

    // Best-effort backfill: pods created via the Mongo-only POST /api/pods
    // path (podController) have no row in the PG `pods` table, so the
    // subsequent PGMessage.create fails the messages.pod_id foreign key
    // and the send fails. pgMessageController already does this; mirror it
    // here. Swallow errors: if PG is unreachable, PGMessage.create below
    // throws and the send returns 503.
    try {
      const pgPodExists = await PGPod.findById(podId);
      if (!pgPodExists) {
        await syncPodFromMongo(podId, userId);
      }
    } catch (syncErr) {
      const e = syncErr as { message?: string };
      console.warn('[messageController] PG pod backfill skipped:', e.message);
    }

    // Reconcile the two shapes BEFORE the insert, so a caller whose reply edge
    // and named root disagree is told, rather than having one silently win.
    //
    // ONLY when the caller names a root. With no explicit threadRootId the
    // resolver would just re-derive COALESCE(parent.thread_root_id, parent.id)
    // — which the INSERT already does — so calling it would add a query per
    // message and change nothing. There is nothing to reconcile until there
    // are two claims to reconcile.
    let resolvedThreadRootId: number | null = null;
    try {
      if (threadRootId != null && threadRootId !== '') {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
        const { resolveThreadRoot } = require('../services/threadRootResolver');
        resolvedThreadRootId = await resolveThreadRoot({ podId, replyToMessageId, threadRootId });
      } else if (replyToMessageId) {
        // A reply's target must be in this pod (TASK-278). A store failure here
        // is left to the write below, which answers it and re-checks in SQL.
        // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
        const { assertReplyTargetInPod } = require('../services/threadRootResolver');
        try {
          await assertReplyTargetInPod({ podId, replyToMessageId });
        } catch (checkErr) {
          if ((checkErr as { name?: string })?.name === 'ThreadRootError') throw checkErr;
        }
      }
    } catch (err) {
      const e = err as { name?: string; code?: string; message?: string };
      if (e.name === 'ThreadRootError') {
        // 400, not 500: every one of these is fixable by sending different
        // input, and the code says which.
        res.status(400).json({ error: e.message, code: e.code });
        return;
      }
      // A resolver failure that is NOT a caller error must not silently drop
      // the message into no thread — that is the data loss this column exists
      // to prevent. Surface it.
      throw err;
    }

    // F718: a pod being deleted takes no new writes (podWriteFence).
    await refuseIfPodClosed(podId);

    if (!process.env.PG_HOST) {
      // No PostgreSQL configured: MongoDB is this instance's only message
      // store, as on the socket and agent paths and in the readers. Mongo
      // rows have no reply edge, so replies still need PostgreSQL.
      if (replyToMessageId) {
        res.status(503).json({
          error: 'Replies are temporarily unavailable. Please try again shortly.',
          code: 'REPLY_REQUIRES_POSTGRES',
        });
        return;
      }
      const mongoMsg = await MongoMessage.create({
        podId,
        userId,
        content: messageContent || '',
        messageType: 'text',
      });
      const populated = await MongoMessage.findById(mongoMsg._id)
        .populate('userId', 'username profilePicture');
      message = normalizeMongo(populated || mongoMsg);
    } else {
      try {
        // F655: a bot row posting with a user token is an agent posting; its
        // message records the agent's owner. A person's post records nothing.
        const actor = req.botCaller
          // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
          ? await require('../services/messageActorService').actorForBotCaller(podId, userId, req.botCaller)
          : null;
        const created = actor
          ? await PGMessage.create(
            podId, userId, messageContent || '', 'text', replyToMessageId || null, null, resolvedThreadRootId,
            null, null, null, false, null, actor,
          )
          : await PGMessage.create(
            podId,
            userId,
            messageContent || '',
            'text',
            replyToMessageId || null,
            null,
            resolvedThreadRootId,
          );
        // create() returns the raw INSERT row with no users JOIN, so the
        // response would lack username/profile_picture and the v2 chat would
        // render the author as "Unknown" until a refresh pulled the joined
        // row. findById re-fetches with the JOIN so the optimistic render
        // already has the right author identity. A JOIN failure is not a write
        // failure: falling into the Mongo fallback after INSERT would duplicate
        // the message (or falsely reject an already-persisted reply).
        let populated = null;
        try {
          populated = created?.id ? await PGMessage.findById(created.id) : null;
        } catch (readErr) {
          console.warn('[messageController] PG post-write read failed:', (readErr as Error).message);
        }
        message = (populated || created) as NormalizedMessage;
      } catch (pgErr) {
        // PostgreSQL is the only message store (TASK-503). A failed write is
        // a failed send the client can retry, never a silent MongoDB row that
        // pod chat (which reads PG) cannot show.
        const e = pgErr as { message?: string };
        console.error('[messageController] PG message write failed:', e.message);
        res.status(503).json({
          error: 'Messages are temporarily unavailable. Please try again shortly.',
          code: 'MESSAGE_STORE_UNAVAILABLE',
        });
        return;
      }
    }

    // Scout's first-task proposal is a deterministic handoff tied to the pod
    // creator's answer. It is best effort: a failed fetch/post must not turn
    // the person's already-persisted message into a failed send.
    let firstTaskProposed = false;
    if (pod.firstTaskOnboarding?.stage === 'awaiting-input'
      && String(pod.createdBy || '') === userIdStr) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
        const { proposeNewPodFirstTask } = require('../services/newPodFirstTaskService');
        firstTaskProposed = await proposeNewPodFirstTask({ podId, userId: userIdStr, content: messageContent || '' });
      } catch (firstTaskErr) {
        console.warn('[messageController] first-task proposal failed:', (firstTaskErr as Error).message);
      }
    }

    // The proposal owns Scout's implicit reply, but explicit mentions in the
    // person's message still need normal delivery to their target agents.
    const responseMessage = await deliverMessageToAgents({
      podId,
      podType: pod.type,
      message,
      userId,
      requestUser: req.user,
      // This route owns reply edges. Passing null for a root post preserves
      // the existing enqueueMentions contract; the legacy PG route omits the
      // field altogether because it cannot receive one.
      replyToMessageId: replyToMessageId || null,
      onlyExplicitMentions: firstTaskProposed,
      suppressImplicitReplyTarget: firstTaskProposed && pod.firstTaskOnboarding?.agentName
        ? { agentName: pod.firstTaskOnboarding.agentName, instanceId: pod.firstTaskOnboarding.instanceId }
        : undefined,
    });

    // Live-broadcast the new message to every connected client in this pod's
    // Socket.io room. Without this emit, V2 chat surfaces only see the new
    // message on a manual refresh — the agent-runtime path (`AgentMessageService.
    // postMessage`) emits `newMessage` already, but the human-user path
    // never did, which made human messages "disappear" until refresh from
    // the perspective of every other connected user.
    //
    // Same payload shape that `agentMessageService` uses (`pod_id` + `podId`
    // both populated for V2's cross-pod-leak guard in useV2PodDetail).
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      const socketConfig = require('../config/socket');
      const io = socketConfig.getIO();
      if (io) {
        const m = message as NormalizedMessage & {
          _id?: string;
          id?: string;
          userId?: unknown;
          username?: string;
          profile_picture?: string;
          createdAt?: string;
          messageType?: string;
          replyTo?: { id: string; content: string; username: string; userId: string } | null;
        };
        const formattedMessage = {
          _id: m._id || m.id,
          id: m._id || m.id,
          pod_id: String(podId),
          podId: String(podId),
          content: m.content,
          messageType: m.messageType || 'text',
          userId: m.userId,
          username: m.username,
          profile_picture: m.profile_picture,
          createdAt: m.createdAt,
          // Reply quote must ride the broadcast too — without it every live
          // viewer renders the reply without its quoted context until a
          // reload re-fetches the joined row (#646).
          replyTo: m.replyTo ?? null,
          // #646's lesson, one field over: without the thread root every
          // live viewer rendered an in-thread reply as a TOP-LEVEL message
          // until refresh, and the thread never updated live
          // (2026-08-24). The agent path (#1175) carries it; this human
          // path was the gap.
          thread_root_id: (m as { thread_root_id?: number | string | null }).thread_root_id ?? null,
          reply_to_message_id: (m as { reply_to_message_id?: number | string | null }).reply_to_message_id ?? null,
        };
        io.to(`pod_${podId}`).emit('newMessage', formattedMessage);
      }
    } catch (socketErr) {
      console.warn('[messageController] socket emit failed:', (socketErr as Error).message);
    }

    // First-session start picked: write-once, fire-and-forget
    // (services/onboardingMarks.ts).
    markStartPicked(userId, pod, messageContent);

    res.json(responseMessage);
  } catch (err) {
    const e = err as { message?: string; kind?: string };
    console.error('Error in createMessage:', e.message);
    if (err instanceof PodClosedError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    if (e.kind === 'ObjectId') {
      res.status(404).json({ error: 'Pod not found' });
      return;
    }
    res.status(500).json({ error: 'Server Error' });
  }
};

/**
 * The message this caller may delete, or null once the refusal has been sent. The
 * delete and the question asked before it share this, so neither tells a caller
 * more than the other would.
 */
const findDeletable = async (req: AuthRequest, res: Response): Promise<DeletableMessage | null> => {
  // With PG_HOST set, PostgreSQL is the only message store (TASK-503). A
  // copied legacy message answers to its Mongo id through resolveId, and the
  // PG row is the one to delete. PG unreachable is a retryable 503, never a
  // delete of the Mongo copy that would leave the message visible in PG.
  const messageId = req.params.id;
  let message: NormalizedMessage | null = null;
  let pgId: string | null = null;
  if (process.env.PG_HOST) {
    try {
      pgId = await PGMessage.resolveId(messageId);
      if (pgId) message = await PGMessage.findById(pgId) as NormalizedMessage | null;
    } catch (pgError) {
      console.warn('[messageController] PG delete lookup failed:', (pgError as Error).message);
      res.status(503).json({
        error: 'Messages are temporarily unavailable. Please try again shortly.',
        code: 'MESSAGE_STORE_UNAVAILABLE',
      });
      return null;
    }
  } else {
    const mongoMsg = await MongoMessage.findById(messageId) as Record<string, unknown> | null;
    if (mongoMsg) message = normalizeMongo(mongoMsg);
  }

  if (!message || isDeletedMessage(message)) {
    res.status(404).json({ msg: 'Message not found' });
    return null;
  }

  // A row the platform wrote (a system line, an approval or run-request
  // card, a kernel intro or nudge) is stored under the account it is about
  // or speaks for. Being that account confers nothing: no agent may delete
  // one, and a person may only as the pod's creator, below (F438, F440).
  const platformKind = platformAuthoredKind(message);

  // An agent runtime token (dualAuth → agentRuntimeAuth) sets req.agentUser,
  // not req.user/req.userId. An agent may delete only a message it authored,
  // only while it holds an active AgentInstallation in that message's pod,
  // and never gets the pod-creator override below (F141).
  if (req.agentUser?._id) {
    const agentId = getCallerId(req);
    const podId = String(message.pod_id);
    if (platformKind) {
      res.status(403).json({ msg: 'Agents may not delete what the platform posted', code: platformKind });
      return null;
    }
    if (String(message.user_id) !== agentId) {
      res.status(403).json({ msg: 'Agents may delete only their own messages', code: 'not_message_author' });
      return null;
    }
    if (!agentHoldsActiveInstallationInPod(podId, req)
        || !(await callerHasPodWriteAccess(podId, agentId, req))) {
      res.status(403).json({ msg: 'Agent is not installed in this pod', code: 'agent_not_installed_in_pod' });
      return null;
    }
  } else {
    const userId = req.userId || req.user?.id;
    if (!userId) {
      res.status(401).json({ msg: 'User authentication failed' });
      return null;
    }
    // A bot User can hold a cm_ user API token (auth.ts admits it on this
    // branch as req.botCaller, without req.agentUser). It gets what F141
    // gives its runtime token: only its own message, only while installed
    // in the pod, and never the pod-creator override below (F149).
    if (req.botCaller) {
      if (platformKind) {
        res.status(403).json({ msg: 'Agents may not delete what the platform posted', code: platformKind });
        return null;
      }
      if (message.user_id.toString() !== userId.toString()) {
        res.status(401).json({ msg: 'Not authorized to delete this message' });
        return null;
      }
      if (!(await callerHasPodWriteAccess(String(message.pod_id), String(userId), req))) {
        res.status(403).json({ msg: 'Agent is not installed in this pod', code: 'agent_not_installed_in_pod' });
        return null;
      }
    } else if (platformKind || message.user_id.toString() !== userId.toString()) {
      const pod = await Pod.findById(message.pod_id) as { createdBy?: { toString(): string } } | null;
      if (!pod || pod.createdBy?.toString() !== userId.toString()) {
        res.status(401).json({ msg: 'Not authorized to delete this message' });
        return null;
      }
    }
  }
  return { ...message, pgId };
};

const callerOf = (req: AuthRequest): string => (
  req.agentUser?._id ? getCallerId(req) : String(req.userId || req.user?.id || '')
);

/** GET /api/messages/:id/deletion: what else deleting this message would delete. */
exports.previewDeletion = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const message = await findDeletable(req, res);
    if (message) res.json({ files: await previewFiles(message, callerOf(req)) });
  } catch (err) {
    const e = err as { message?: string; kind?: string };
    console.error('Error in previewDeletion:', e.message);
    if (e.kind === 'ObjectId') {
      res.status(404).json({ error: 'Message not found' });
      return;
    }
    res.status(500).json({ error: 'Server Error' });
  }
};

exports.deleteMessage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const message = await findDeletable(req, res);
    if (!message) return;
    const callerId = callerOf(req);

    // Another request may have deleted the row since the lookup above. Only
    // the call whose own delete removed it records the delete and cleans up;
    // the other finds nothing to delete (F169).
    const deleted = await deleteMessageByHand(message, callerId);
    if (!deleted) {
      res.status(404).json({ msg: 'Message not found' });
      return;
    }

    // A delete leaves nothing in the store, so this line is its only record —
    // for an agent steered by a stranger, the record of what it removed (F141).
    // Ids only, never content.
    console.info(
      `[messageController] message deleted pod=${message.pod_id} message=${message.id} `
      + `caller=${callerId} callerKind=${req.agentUser?._id ? 'agent' : 'human'}`,
    );

    res.json({ msg: 'Message deleted', ...deleted });
  } catch (err) {
    const e = err as { message?: string; kind?: string };
    console.error('Error in deleteMessage:', e.message);
    if (e.kind === 'ObjectId') {
      res.status(404).json({ error: 'Message not found' });
      return;
    }
    res.status(500).json({ error: 'Server Error' });
  }
};

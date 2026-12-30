import type { Request, Response } from 'express';
import { platformAuthoredKind } from '../services/platformAuthoredMessage';
import { refuseIfPodClosed, PodClosedError } from '../services/podWriteFence';
import { isDeletedMessage } from '../services/deletedMessage';
import { deleteMessageByHand, type DeletableMessage } from '../services/messageDeletionService';

// eslint-disable-next-line global-require
const PGPod = require('../models/pg/Pod');
// eslint-disable-next-line global-require
const PGMessage = require('../models/pg/Message');
// eslint-disable-next-line global-require
const { isListedPodMember } = require('../utils/isPodMember');
// eslint-disable-next-line global-require
const MongoPod = require('../models/Pod');
// eslint-disable-next-line global-require
const { deliverMessageToAgents } = require('../services/messageAgentDeliveryService');
// eslint-disable-next-line global-require
const { syncPodFromMongo } = require('../services/pgPodSyncService');
// eslint-disable-next-line global-require
const { gateWelcomeHostedActions } = require('../services/welcomeHostedStart');

interface AuthRequest extends Request {
  userId?: string;
  user?: { id: string; username?: string };
}

type CreatedMessage = {
  _id?: string;
  id?: string;
  content?: string;
  text?: string;
  messageType?: string;
  message_type?: string;
  createdAt?: unknown;
  created_at?: unknown;
  username?: string;
  user?: { username?: string };
  userId?: { username?: string } | string;
};

// Mongo `members` is the membership truth for the PG chat path (TASK-162). The
// PG `pod_members` row is a lazily-synced mirror, and it used to be trusted as
// proof: `PGPod.create` inserts the owner unconditionally and `syncPodFromMongo`
// backfills Mongo's `createdBy`, so a leave plus any later backfill re-created a
// row for someone no longer in the pod. Measured read-only on production
// (727 rows): 77 rows present in PG and absent from their pod's
// Mongo `members` — 36 of them the pod's own creator — plus 140 rows pointing at
// a pod id Mongo does not have, which passed membership because the fallback
// never consulted Mongo. Reading Mongo at request time settles both classes,
// and the stored-row cleanup is a separate script.
//
// The rule is the one `createMessage` runs (controllers/messageController.ts):
// `pod.members` alone. A PG write must not admit anyone the pod's own write path
// would refuse.
async function isPodMemberInMongo(podId: string, userId: string): Promise<boolean> {
  try {
    // CastError for a malformed id and a null row for a pod Mongo no longer has
    // both mean "not a member" rather than an error.
    const mongoPod = await MongoPod.findById(podId).select('members').lean();
    if (!isListedPodMember(mongoPod, userId)) return false;
    // Warm the mirror the PG listings still read. This write grants nothing:
    // the row was the defect, not the fix. Failure to warm a cache must not deny
    // a member either, so it is swallowed rather than failing the request — and
    // it is awaited, not detached, so a rejection cannot surface as an
    // unhandled one.
    try {
      await PGPod.addMember(podId, userId);
    } catch {
      // cache write only
    }
    return true;
  } catch {
    return false;
  }
}

exports.getMessages = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { podId } = req.params;
    const { limit = 50, before } = req.query as { limit?: number; before?: string };

    if (!podId) {
      res.status(400).json({ msg: 'Pod ID is required' });
      return;
    }

    const userId = req.userId || req.user?.id;
    if (!userId) {
      res.status(401).json({ msg: 'User authentication failed' });
      return;
    }

    // Order matters. syncPodFromMongo inserts the pod's owner into pod_members
    // as a side effect of PGPod.create, so backfilling BEFORE the membership
    // check let a non-member manufacture the very row the check then read back
    // — a complete read bypass on any pod not yet mirrored into PG. Existence
    // is resolved first (read-only, so it cannot grant anything) to preserve
    // the 404-for-missing / 401-for-non-member contract, then authorization,
    // and only then the backfill.
    let pod = await PGPod.findById(podId);
    if (!pod) {
      const mongoPod = await MongoPod.findById(podId).select('_id').lean();
      if (!mongoPod) {
        res.status(404).json({ msg: 'Pod not found' });
        return;
      }
    }

    const isMember = await isPodMemberInMongo(podId, userId);
    if (!isMember) {
      res.status(401).json({ msg: 'Not authorized to view messages in this pod' });
      return;
    }

    if (!pod) {
      pod = await syncPodFromMongo(podId, userId);
      if (!pod) {
        res.status(404).json({ msg: 'Pod not found' });
        return;
      }
    }

    const messages = await PGMessage.findByPodId(podId, limit, before);
    res.json(await gateWelcomeHostedActions(messages, podId, userId));
  } catch (err) {
    const e = err as { message?: string; kind?: string };
    console.error('Error in PG getMessages:', e.message);
    if (e.kind === 'ObjectId') {
      res.status(404).json({ msg: 'Pod not found' });
      return;
    }
    res.status(500).send('Server Error');
  }
};

exports.createMessage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { podId } = req.params;
    const { content } = req.body as { content?: string };

    if (!podId) {
      res.status(400).json({ msg: 'Pod ID is required' });
      return;
    }

    const userId = req.userId || req.user?.id;
    if (!userId) {
      res.status(401).json({ msg: 'User authentication failed' });
      return;
    }

    const pod = (await PGPod.findById(podId)) || (await syncPodFromMongo(podId, userId));
    if (!pod) {
      res.status(404).json({ msg: 'Pod not found' });
      return;
    }

    const isMember = await isPodMemberInMongo(podId, userId);
    if (!isMember) {
      res.status(401).json({ msg: 'Not authorized to post in this pod' });
      return;
    }

    // F718: a pod being deleted takes no new writes (podWriteFence).
    await refuseIfPodClosed(podId);

    // F655: a bot row posting with a user token is an agent posting; its
    // message records the agent's owner. A person's post records nothing.
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const actor = req.botCaller ? await require('../services/messageActorService').actorForBotCaller(
      podId, userId, req.botCaller,
    ) : null;
    const newMessage = actor
      ? await PGMessage.create(podId, userId, content, 'text', null, null, null, null, null, null, false, null, actor)
      : await PGMessage.create(podId, userId, content);
    // Match the primary controller: the post-write JOIN supplies the author
    // for the response and wake frame, while the INSERT row remains a valid
    // persisted-message fallback if that re-read is unavailable.
    const message = ((await PGMessage.findById(newMessage.id)) || newMessage) as CreatedMessage;

    // This endpoint is older than the PG-primary /api/messages path, but it
    // still writes the same user-authored messages. It has no reply-edge
    // request field, so deliberately omit replyToMessageId here; the shared
    // delivery service distinguishes omission from the primary route's null.
    const responseMessage = await deliverMessageToAgents({
      podId,
      podType: pod.type,
      message,
      userId,
      requestUser: req.user,
    });

    res.json(responseMessage);
  } catch (err) {
    const e = err as { message?: string; kind?: string };
    console.error('Error in PG createMessage:', e.message);
    if (err instanceof PodClosedError) {
      res.status(err.status).json({ msg: err.message, code: err.code });
      return;
    }
    if (e.kind === 'ObjectId') {
      res.status(404).json({ msg: 'Pod not found' });
      return;
    }
    res.status(500).send('Server Error');
  }
};

exports.updateMessage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { content } = req.body as { content?: string };
    const message = await PGMessage.findById(req.params.id) as
      { user_id?: string; message_type?: string; author_kind?: string | null; payload?: unknown } | null;
    if (!message) {
      res.status(404).json({ msg: 'Message not found' });
      return;
    }
    // Text the platform wrote is stored under the account it is about or
    // speaks for, so no one may rewrite it: not a system line (F438), and not
    // an approval card's fallback or a kernel post (F440).
    const platformKind = platformAuthoredKind(message);
    if (platformKind) {
      res.status(403).json({ msg: 'What the platform posted cannot be edited', code: platformKind });
      return;
    }
    if (message.user_id !== req.user?.id) {
      res.status(401).json({ msg: 'Not authorized to update this message' });
      return;
    }
    const updatedMessage = await PGMessage.update(req.params.id, content);
    res.json(updatedMessage);
  } catch (err) {
    const e = err as { message?: string; kind?: string };
    console.error(e.message);
    if (e.kind === 'ObjectId') {
      res.status(404).json({ msg: 'Message not found' });
      return;
    }
    res.status(500).send('Server Error');
  }
};

exports.deleteMessage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ msg: 'Message ID is required' });
      return;
    }

    const message = await PGMessage.findById(id) as
      (DeletableMessage & { message_type?: string; author_kind?: string | null; payload?: unknown }) | null;
    if (!message || isDeletedMessage(message)) {
      res.status(404).json({ msg: 'Message not found' });
      return;
    }

    const userId = req.userId || req.user?.id;
    if (!userId) {
      res.status(401).json({ msg: 'User authentication failed' });
      return;
    }

    // Same rule as DELETE /api/messages/:id (F438, F440): what the platform
    // posted confers nothing on the account it is stored under. An agent never
    // deletes it; a person does only as the pod's owner.
    const platformKind = platformAuthoredKind(message);
    if (platformKind && req.botCaller) {
      res.status(403).json({ msg: 'Agents may not delete what the platform posted', code: platformKind });
      return;
    }

    if (platformKind || message.user_id !== userId) {
      // F183: the owner is Mongo's `createdBy`, never PG `pods.created_by`.
      // The PG column is a mirror and drifts (39 production pods disagreed on
      // 2026-11-05), so trusting it let a wrong owner delete other people's
      // messages and refused the real one. A pod Mongo does not have, or a
      // malformed id, has no owner who may delete someone else's message.
      // A failed read is an outage, not a verdict: it still deletes nothing,
      // but answers 503 so the real owner is not told they lack the right.
      let ownerId = '';
      try {
        const mongoPod = await MongoPod.findById(message.pod_id).select('createdBy').lean() as
          { createdBy?: { toString(): string } } | null;
        ownerId = mongoPod?.createdBy ? String(mongoPod.createdBy) : '';
      } catch (ownerErr) {
        if ((ownerErr as { name?: string })?.name !== 'CastError') {
          console.error('Error in PG deleteMessage owner lookup:', (ownerErr as Error)?.message);
          res.status(503).json({ msg: 'Could not check the pod owner; try again' });
          return;
        }
      }
      if (!ownerId || ownerId !== String(userId)) {
        res.status(401).json({ msg: 'Not authorized to delete this message' });
        return;
      }
    }

    const deleted = await deleteMessageByHand(message, String(userId));
    if (!deleted) {
      res.status(404).json({ msg: 'Message not found' });
      return;
    }
    res.json({ msg: 'Message deleted', ...deleted });
  } catch (err) {
    const e = err as { message?: string; kind?: string };
    console.error('Error in PG deleteMessage:', e.message);
    if (e.kind === 'ObjectId') {
      res.status(404).json({ msg: 'Message not found' });
      return;
    }
    res.status(500).send('Server Error');
  }
};

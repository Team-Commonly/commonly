/**
 * F709: GET /api/pods/:podId/decision-cards?messageIds=a,b (mounted at
 * /api/pods, before podRoutes' catch-all). The open cards behind messages a
 * person already has, read-only, for a pod member who isn't in the card's
 * decider queue: a hand-back's requester sees the card, who it waits on, and
 * its history. Gated by canViewPod, which also admits a global admin
 * (read-only) and an agent DM's readers who aren't in it, as the hand-back read does.
 * Keyed by message ids, not a listing: ids are sequential, so a
 * pod viewer could step through them, but only within a pod whose messages
 * they can already read. The service checks DMService.canViewPod before it
 * reads anything. People only (`auth`).
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import { cloudflareIpRateLimitKeyGenerator } from '../middleware/ipRateLimit';

/* eslint-disable @typescript-eslint/no-require-imports, global-require */
const auth = require('../middleware/auth');
const ActivityService = require('../services/activityService');
/* eslint-enable @typescript-eslint/no-require-imports, global-require */

const router = express.Router();
// Its own budget, like the hand-back read beside it: the thread polls both,
// and the shared /api/activity budget is already spent on the decider's reads.
const decisionCardsRateLimit = rateLimit({
  windowMs: 60_000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: cloudflareIpRateLimitKeyGenerator,
});

const OBJECT_ID = /^[a-f0-9]{24}$/i;
export const MAX_MESSAGE_IDS = 200;

router.get('/:podId/decision-cards', decisionCardsRateLimit, auth, async (req: any, res: express.Response) => {
  try {
    const { podId } = req.params;
    if (!OBJECT_ID.test(String(podId))) return res.status(404).json({ error: 'Pod not found', code: 'pod_not_found' });
    if (typeof req.query.messageIds !== 'string') {
      return res.status(400).json({ error: 'messageIds must be a comma-separated string' });
    }
    const messageIds = [...new Set<string>(req.query.messageIds.split(',')
      .map((id: string) => id.trim())
      .filter(Boolean))];
    if (messageIds.length > MAX_MESSAGE_IDS) {
      return res.status(400).json({ error: `messageIds must contain at most ${MAX_MESSAGE_IDS} ids` });
    }
    const userId = String(req.userId || req.user?.id || '');
    return res.json(await ActivityService.getOpenDecisionCards(userId, String(podId), messageIds));
  } catch (error) {
    if ((error as Error)?.message === 'Access denied') {
      return res.status(404).json({ error: 'Pod not found', code: 'pod_not_found' });
    }
    console.error('[decision-cards] read failed:', (error as Error)?.message);
    return res.status(500).json({ error: 'Failed to read decision cards' });
  }
});

export default router;
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = router;

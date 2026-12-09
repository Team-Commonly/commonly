/**
 * TASK-513 slice 3: the owner's view of their agent's `commonly_*` calls.
 *
 * GET /agents/:name/instances/:instanceId/commonly-calls answers the person
 * the agent's record names as its owner (`botMetadata.ownerUserId`), and only
 * from pods the record is on for and that person is an actual member of: the
 * pods whose record they can already read. Admins get no wider view, because
 * record lines are for members (recordService.isRecordReader).
 *
 * `enabled: false` means there is nothing this person could see: the record
 * is off, or on for none of their pods. The page hides the row then, rather
 * than show an empty list that reads as "no calls".
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import { createHash } from 'crypto';
import { cloudflareIpRateLimitKeyGenerator } from '../../middleware/ipRateLimit';
import Pod from '../../models/Pod';
import User from '../../models/User';
import AgentIdentityService from '../../services/agentIdentityService';
import { isRecordEnabled, isRecordReader } from '../../services/recordService';
import { readAgentCommonlyCalls } from '../../services/commonlyCallLog';
import { RecordStoreUnavailableError } from '../../repositories/recordChainRepository';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const auth = require('../../middleware/auth');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getUserId, normalizeInstanceId } = require('./helpers');

const router = express.Router();

/** How many of the newest calls the view shows. */
const COMMONLY_CALLS_SHOWN = 50;

const callsLimit = rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: express.Request): string => {
    const bearer = req.get('Authorization');
    if (bearer) return `commonly-calls:${createHash('sha256').update(bearer).digest('hex').slice(0, 16)}`;
    return cloudflareIpRateLimitKeyGenerator(req as never);
  },
  handler: (_req, res) => res.status(429).json({ code: 'rate_limited' }),
});

router.get('/agents/:name/instances/:instanceId/commonly-calls', callsLimit, auth, async (req: any, res: any) => {
  try {
    const userId = String(getUserId(req) || '');
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const agentName = String(req.params.name || '').toLowerCase();
    const instanceId = normalizeInstanceId(req.params.instanceId);
    const username = AgentIdentityService.buildAgentUsername(agentName, instanceId);
    const agentUser: any = await User.findOne({ username, isBot: true }).select('_id botMetadata.ownerUserId').lean();
    if (!agentUser) return res.status(404).json({ error: 'Agent not found' });
    if (String(agentUser.botMetadata?.ownerUserId || '') !== userId) {
      return res.status(403).json({ error: 'Only the agent\'s owner can see its calls' });
    }
    res.set('Cache-Control', 'no-store');
    if (!String(process.env.RECORD_V1_PODS || '').trim()) return res.json({ enabled: false, calls: [] });

    const pods: any[] = await Pod.find({ members: userId }).select('name members').lean();
    const readable = pods.filter((pod) => isRecordEnabled(String(pod._id)) && isRecordReader(pod.members, userId));
    if (readable.length === 0) return res.json({ enabled: false, calls: [] });

    const nameById = new Map(readable.map((pod) => [String(pod._id), pod.name || null]));
    const calls = await readAgentCommonlyCalls(String(agentUser._id), [...nameById.keys()], COMMONLY_CALLS_SHOWN);
    return res.json({
      enabled: true,
      calls: calls.map((call) => ({ ...call, podName: nameById.get(call.podId) || null })),
    });
  } catch (error) {
    // An outage is never an empty list.
    if (error instanceof RecordStoreUnavailableError) {
      return res.status(503).json({ error: 'The record store is unavailable' });
    }
    console.error('[commonly-calls] read failed:', (error as Error).name);
    return res.status(500).json({ error: 'Failed to load the agent\'s calls' });
  }
});

module.exports = router;
module.exports.COMMONLY_CALLS_SHOWN = COMMONLY_CALLS_SHOWN;
export {};

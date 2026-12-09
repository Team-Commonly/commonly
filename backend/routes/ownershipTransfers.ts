/**
 * F659: handing an agent or a pod to another person.
 *
 *   GET  /api/ownership-transfers                 the caller's pending handovers (incoming and outgoing)
 *   GET  /api/ownership-transfers/options         who the owner can hand an agent or pod to
 *   POST /api/ownership-transfers                 start one: { kind: 'agent', agentName, instanceId?, toUserId }
 *                                                 or { kind: 'pod', podId, toUserId }
 *   POST /api/ownership-transfers/:id/accept      the recipient takes it
 *   POST /api/ownership-transfers/:id/decline     the recipient turns it down
 *   POST /api/ownership-transfers/:id/cancel      the person who offered it takes it back
 *   POST /api/ownership-transfers/retire-agent    admin: stop an agent whose owner is gone
 *
 * Human sessions only: an agent's runtime token, or an agent holding a user
 * token, is refused (`agent_caller_refused`).
 * The rules live in services/ownershipTransferService.ts.
 */
import express from 'express';
// ESM import so CodeQL recognises the limiter on these database-backed routes.
import rateLimit from 'express-rate-limit';
import { humanCredentialRateLimitKey } from '../middleware/credentialRateLimitKey';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const auth = require('../middleware/auth');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const service = require('../services/ownershipTransferService');

const router = express.Router();

// A handover is rare: an owner offers, a recipient answers. Thirty a minute per
// session leaves room for a page's reads and retries, and caps a loop over the
// ownership reads (every route here reads agents, pods and installations).
const ownershipRateLimit = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: (req: express.Request) => humanCredentialRateLimitKey(req),
  handler: (_req: express.Request, res: express.Response) => res.status(429).json({ error: 'rate_limited' }),
});

router.use(ownershipRateLimit);

type AuthedRequest = express.Request & { user?: { id?: string }; userId?: string };

const callerOf = (req: AuthedRequest): string => String(req.user?.id || req.userId || '');

/**
 * `auth` also lets an agent through with a user token (`req.botCaller`), and
 * agents create pods and install other agents, so they can "own" both. None of
 * these routes is theirs: a handover is a person's decision.
 */
const humanOnly = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const caller = req as { botCaller?: unknown; agentUser?: unknown };
  if (caller.botCaller || caller.agentUser) {
    return res.status(403).json({ error: 'agent_caller_refused', message: 'Only a person can hand something over' });
  }
  return next();
};

const send = (res: express.Response, error: unknown, label: string) => {
  if (error instanceof service.OwnershipTransferError) {
    const e = error as { status: number; code: string; message: string; detail?: Record<string, unknown> };
    return res.status(e.status).json({ error: e.code, message: e.message, ...(e.detail || {}) });
  }
  console.error(`[ownership-transfers] ${label} failed:`, (error as Error)?.message);
  return res.status(500).json({ error: 'server_error', message: 'Server error' });
};

router.get('/', auth, humanOnly, async (req: AuthedRequest, res) => {
  try {
    return res.json(await service.listTransfers(callerOf(req)));
  } catch (error) {
    return send(res, error, 'list');
  }
});

router.get('/options', auth, humanOnly, async (req: AuthedRequest, res) => {
  try {
    const kind = req.query.kind === 'pod' ? 'pod' : 'agent';
    return res.json(await service.transferOptions({
      actorId: callerOf(req),
      kind,
      agentName: typeof req.query.agentName === 'string' ? req.query.agentName : undefined,
      instanceId: typeof req.query.instanceId === 'string' ? req.query.instanceId : undefined,
      podId: typeof req.query.podId === 'string' ? req.query.podId : undefined,
    }));
  } catch (error) {
    return send(res, error, 'options');
  }
});

router.post('/', auth, humanOnly, async (req: AuthedRequest, res) => {
  try {
    const body = req.body || {};
    const toUserId = typeof body.toUserId === 'string' ? body.toUserId : '';
    if (body.kind === 'agent') {
      const transfer = await service.startAgentTransfer({
        actorId: callerOf(req),
        agentName: typeof body.agentName === 'string' ? body.agentName : '',
        instanceId: typeof body.instanceId === 'string' ? body.instanceId : undefined,
        toUserId,
      });
      return res.status(201).json({ transfer });
    }
    if (body.kind === 'pod') {
      const transfer = await service.startPodTransfer({
        actorId: callerOf(req), podId: typeof body.podId === 'string' ? body.podId : '', toUserId,
      });
      return res.status(201).json({ transfer });
    }
    return res.status(400).json({ error: 'invalid_request', message: 'kind must be agent or pod' });
  } catch (error) {
    return send(res, error, 'start');
  }
});

router.post('/retire-agent', auth, humanOnly, async (req: AuthedRequest, res) => {
  try {
    const body = req.body || {};
    return res.json(await service.retireOrphanedAgent({
      actorId: callerOf(req),
      agentName: typeof body.agentName === 'string' ? body.agentName : '',
      instanceId: typeof body.instanceId === 'string' ? body.instanceId : undefined,
    }));
  } catch (error) {
    return send(res, error, 'retire');
  }
});

const ending = (fn: (input: { actorId: string; id: string }) => Promise<unknown>, label: string) => (
  async (req: AuthedRequest, res: express.Response) => {
    try {
      return res.json(await fn({ actorId: callerOf(req), id: String(req.params.id || '') }));
    } catch (error) {
      return send(res, error, label);
    }
  }
);

router.post('/:id/accept', auth, humanOnly, ending(service.acceptTransfer, 'accept'));
router.post('/:id/decline', auth, humanOnly, ending(service.declineTransfer, 'decline'));
router.post('/:id/cancel', auth, humanOnly, ending(service.cancelTransfer, 'cancel'));

module.exports = router;
export {};

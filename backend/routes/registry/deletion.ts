/**
 * F818: an owner deletes their agent.
 *
 *   GET  /api/registry/agents/:name/deletion?instanceId=   what it would touch
 *   POST /api/registry/agents/:name/delete                 { instanceId?, clearMemory? }
 *
 * A person's own session only: an agent holding a user token can own other
 * agents, and none of them is its to delete. The memory is cleared only when
 * `clearMemory` is exactly `true`. The rules live in
 * services/agentDeletionService.ts.
 */
import express from 'express';
// ESM import so CodeQL recognises the limiter on these database-backed routes.
import rateLimit from 'express-rate-limit';
import { humanCredentialRateLimitKey } from '../../middleware/credentialRateLimitKey';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const auth = require('../../middleware/auth');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const service = require('../../services/agentDeletionService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { OwnershipTransferError } = require('../../services/ownershipTransferService');

const router = express.Router();

// The Settings page reads this once per visit, and a delete is rare.
const deletionRateLimit = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: (req: express.Request) => humanCredentialRateLimitKey(req),
  handler: (_req: express.Request, res: express.Response) => res.status(429).json({ error: 'rate_limited' }),
});

type AuthedRequest = express.Request & { user?: { id?: string }; userId?: string };

const callerOf = (req: AuthedRequest): string => String(req.user?.id || req.userId || '');

const humanOnly = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const caller = req as { botCaller?: unknown; agentUser?: unknown };
  if (caller.botCaller || caller.agentUser) {
    return res.status(403).json({ error: 'agent_caller_refused', message: 'Only a person can delete an agent' });
  }
  return next();
};

const send = (res: express.Response, error: unknown, label: string) => {
  if (error instanceof OwnershipTransferError) {
    const e = error as { status: number; code: string; message: string };
    return res.status(e.status).json({ error: e.code, message: e.message });
  }
  console.error(`[agent-delete] ${label} failed:`, (error as Error)?.message);
  return res.status(500).json({ error: 'server_error', message: 'Server error' });
};

router.get('/agents/:name/deletion', deletionRateLimit, auth, humanOnly, async (req: AuthedRequest, res) => {
  try {
    return res.json(await service.deletionPreview({
      actorId: callerOf(req),
      agentName: String(req.params.name),
      instanceId: typeof req.query.instanceId === 'string' ? req.query.instanceId : undefined,
    }));
  } catch (error) {
    return send(res, error, 'preview');
  }
});

router.post('/agents/:name/delete', deletionRateLimit, auth, humanOnly, async (req: AuthedRequest, res) => {
  try {
    const body = req.body || {};
    return res.json(await service.deleteAgent({
      actorId: callerOf(req),
      agentName: String(req.params.name),
      instanceId: typeof body.instanceId === 'string' ? body.instanceId : undefined,
      clearMemory: body.clearMemory === true,
    }));
  } catch (error) {
    return send(res, error, 'delete');
  }
});

module.exports = router;
export {};

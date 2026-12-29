/**
 * The owner's side of a request their agent refused ("Ask it yourself").
 *
 *   GET  /api/owner-asks?podId=X     the caller's own asks in a pod they are in
 *   GET  /api/owner-asks/:id/draft   the request, quoted and addressed to nobody
 *   POST /api/owner-asks/task        { podId, taskId }: the same draft for a task
 *
 * People only: an agent is refused, its owner's included. Nothing here sends a
 * message; the owner does that through the ordinary message route.
 * The rules live in services/ownerAskService.ts.
 */
import express from 'express';
// ESM import so CodeQL recognises the limiter on these database-backed routes.
import rateLimit from 'express-rate-limit';
import { humanCredentialRateLimitKey } from '../middleware/credentialRateLimitKey';
import { agentRuntimeCredential } from '../middleware/agentRuntimeCredential';
import { draftFor, draftForTask, listAsks } from '../services/ownerAskService';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const auth = require('../middleware/auth');

const router = express.Router();

// A pod page lists its asks on each open.
router.use(rateLimit({
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: (req: express.Request) => humanCredentialRateLimitKey(req),
  handler: (_req: express.Request, res: express.Response) => res.status(429).json({ error: 'rate_limited' }),
}));

type AuthedRequest = express.Request & { user?: { id?: string }; userId?: string };

const callerOf = (req: AuthedRequest): string => String(req.user?.id || req.userId || '');
const refuseAgent = (res: express.Response) => (
  res.status(403).json({ error: 'agent_caller_refused', message: 'Only a person can ask for themselves' })
);

// `auth` reads a runtime token as a bad session (401) and lets an agent in on a user token.
const noRuntimeToken = (req: express.Request, res: express.Response, next: express.NextFunction) => (
  agentRuntimeCredential(req).startsWith('cm_agent_') ? refuseAgent(res) : next()
);
const humanOnly = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const caller = req as { botCaller?: unknown; agentUser?: unknown };
  return caller.botCaller || caller.agentUser ? refuseAgent(res) : next();
};
router.use(noRuntimeToken, auth, humanOnly);

const failed = (res: express.Response, error: unknown, label: string) => {
  console.error(`[owner-asks] ${label} failed:`, (error as Error)?.message);
  return res.status(500).json({ error: 'server_error', message: 'Server error' });
};

router.get('/', async (req: AuthedRequest, res) => {
  try {
    return res.json({ asks: await listAsks(callerOf(req), req.query.podId) });
  } catch (error) {
    return failed(res, error, 'list');
  }
});

router.get('/:id/draft', async (req: AuthedRequest, res) => {
  try {
    const { status, body } = await draftFor(callerOf(req), req.params.id);
    return res.status(status).json(body);
  } catch (error) {
    return failed(res, error, 'draft');
  }
});

router.post('/task', async (req: AuthedRequest, res) => {
  try {
    const { status, body } = await draftForTask(callerOf(req), req.body?.podId, req.body?.taskId);
    return res.status(status).json(body);
  } catch (error) {
    return failed(res, error, 'task draft');
  }
});

export default router;
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

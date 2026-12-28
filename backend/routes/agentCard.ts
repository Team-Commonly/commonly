/**
 * F788: the agent's ownership and access page.
 *
 *   GET /api/agent-card/:agentName/:instanceId          the page, as this viewer may read it
 *                                                       (?scope=all widens an instance admin's pods)
 *   PUT /api/agent-card/:agentName/:instanceId/review   the owner sets or clears the review date
 *
 * People only: an agent's runtime token, or an agent holding a user token, is
 * refused with human_only. What each viewer reads is decided in
 * services/agentCardService.ts; docs/agents/agent-record-page.md has the table.
 */
import express from 'express';
// ESM import so CodeQL recognises the limiter on these database-backed routes.
import rateLimit from 'express-rate-limit';
import { agentRuntimeCredential } from '../middleware/agentRuntimeCredential';
import { humanCredentialRateLimitKey } from '../middleware/credentialRateLimitKey';
import { isAgentCaller } from '../services/agentFacingRefusal';
import { AgentCardError, buildAgentCard, setAgentReview } from '../services/agentCardService';

const router = express.Router();

// A page read is a dozen queries over the agent's pods, approvals and grants.
// Thirty a minute per credential covers opening it, the review save and a
// retry or two, and caps a loop over every agent name.
const agentCardRateLimit = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: (req: express.Request) => humanCredentialRateLimitKey(req),
  handler: (_req: express.Request, res: express.Response) => res.status(429).json({ code: 'rate_limited' }),
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const auth = require('../middleware/auth');

type AuthedRequest = express.Request & { user?: { id?: string }; userId?: string };

const callerOf = (req: AuthedRequest): string => String(req.user?.id || req.userId || '');

const refuseAgent = (res: express.Response) => res.status(403)
  .json({ code: 'human_only', message: 'The agent page is for people' });

/**
 * An agent's runtime token is named and refused before `auth`, which would
 * only call it a bad user token. This route never verifies one, so it isn't a
 * runtime-token acceptor (runtimeOutsiderGrantRoutes): the token is refused,
 * whether or not it is valid.
 */
const refuseRuntimeToken = (req: express.Request, res: express.Response, next: express.NextFunction) => (
  agentRuntimeCredential(req).startsWith('cm_agent_') ? refuseAgent(res) : next()
);

/** `auth` lets a bot holding a cm_ user token through as `req.botCaller`. The page is a person's. */
const humanOnly = (req: express.Request, res: express.Response, next: express.NextFunction) => (
  isAgentCaller(req) ? refuseAgent(res) : next()
);

const send = (res: express.Response, error: unknown, label: string) => {
  if (error instanceof AgentCardError) {
    return res.status(error.status).json({ code: error.code, message: error.message });
  }
  const coded = error as { code?: string; status?: number };
  if (coded?.code === 'review_store_unavailable') {
    return res.status(503).json({ code: 'review_store_unavailable', message: 'Review dates are unavailable right now' });
  }
  console.error(`[agent-card] ${label} failed:`, (error as Error)?.name || 'Error');
  return res.status(500).json({ code: 'server_error', message: 'Server error' });
};

router.get('/:agentName/:instanceId', agentCardRateLimit, refuseRuntimeToken, auth, humanOnly, async (req: AuthedRequest, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    return res.json(await buildAgentCard({
      agentName: String(req.params.agentName || ''),
      instanceId: String(req.params.instanceId || ''),
      viewerId: callerOf(req),
      scopeAll: req.query.scope === 'all',
    }));
  } catch (error) {
    return send(res, error, 'read');
  }
});

router.put('/:agentName/:instanceId/review', agentCardRateLimit, refuseRuntimeToken, auth, humanOnly, async (req: AuthedRequest, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    return res.json(await setAgentReview({
      agentName: String(req.params.agentName || ''),
      instanceId: String(req.params.instanceId || ''),
      viewerId: callerOf(req),
      reviewBy: 'reviewBy' in body ? body.reviewBy : undefined,
    }));
  } catch (error) {
    return send(res, error, 'review');
  }
});

export default router;
module.exports = router;

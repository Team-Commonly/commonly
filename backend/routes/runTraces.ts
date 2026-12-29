import express from 'express';
import rateLimit from 'express-rate-limit';
import { cloudflareIpRateLimitKeyGenerator } from '../middleware/ipRateLimit';
import mongoose from 'mongoose';
import AgentRun from '../models/AgentRun';
import ToolCall from '../models/ToolCall';
import { personIdFor } from '../services/recordRedaction';
import { isAgentCaller } from '../services/agentFacingRefusal';

const auth = require('../middleware/auth');
const Pod = require('../models/Pod');
const DMService = require('../services/dmService');
const router = express.Router();
const traceReadLimit = rateLimit({
  windowMs: 60_000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: cloudflareIpRateLimitKeyGenerator,
});

// Trace access follows today's pod access, never the original grant audience
// or the continued existence of the card. Public pod listing is insufficient.
router.get('/:podId/runs/:runId', traceReadLimit, auth, async (req, res) => {
  try {
    const { podId, runId } = req.params;
    if (!mongoose.isObjectIdOrHexString(podId) || !mongoose.isObjectIdOrHexString(runId)) {
      return res.status(404).json({ error: 'trace_not_found' });
    }
    const userId = (req as express.Request & { user?: { id: string }; userId?: string }).user?.id
      || (req as express.Request & { userId?: string }).userId;
    const pod = await Pod.findById(podId).select('members type joinPolicy publicRead communityListed createdBy').lean();
    if (!await DMService.canViewPod(userId, pod, { opening: true })) {
      return res.status(404).json({ error: 'trace_not_found' });
    }
    // Pod-read bypasses admit admins and agent-DM observers, but authorization
    // identities are visible only to actual origin members. This pod is lean
    // and unpopulated, so members are ObjectIds. On a pod anyone can join, a
    // credential owner's id goes only to that owner and the pod's creator
    // (recordRedaction).
    const isOriginMember = pod.members.some((member: unknown) => String(member) === String(userId));
    // An agent reads the trail without the grant or the person whose credential ran.
    const showAttribution = isOriginMember && !isAgentCaller(req);
    // Do not load content-bearing args, results or LLM text even transiently.
    const run = await AgentRun.findOne({ _id: runId, podId })
      .select([
        'agentName instanceId status trigger startedAt completedAt totalTokens errorKind',
        'traceTruncated omittedTurns omittedToolCalls',
        'turns.turnIndex turns.model turns.servedModel turns.fallbacks turns.elapsedMs',
        'turns.promptTokens turns.completionTokens turns.totalTokens',
        'turns.toolCalls.name turns.toolCalls.elapsedMs turns.toolCalls.callId turns.toolCalls.outcome',
      ].join(' '))
      .lean();
    if (!run) return res.status(404).json({ error: 'trace_not_found' });
    const callIds = run.turns.flatMap((turn) => turn.toolCalls.flatMap((call) => (call.callId ? [call.callId] : [])));
    // A PG outage is an error, never an apparently empty successful audit.
    const trail = await ToolCall.listRunReferences(podId, callIds);
    const byId = new Map(trail.map((call) => [call.callId, {
      callId: call.callId, tool: call.tool, outcome: call.outcome,
      at: call.at, durationMs: call.durationMs,
      ...(showAttribution ? { grantId: call.grantId } : {}),
      ...(showAttribution && personIdFor(pod, userId, call.credentialOwnerId) === call.credentialOwnerId
        ? { credentialOwnerId: call.credentialOwnerId } : {}),
    }]));
    res.set('Cache-Control', 'no-store');
    return res.json({
      run: {
        id: String(run._id), podId, agentName: run.agentName, instanceId: run.instanceId,
        status: run.status, trigger: run.trigger, startedAt: run.startedAt,
        completedAt: run.completedAt, totalTokens: run.totalTokens, errorKind: run.errorKind,
        traceTruncated: Boolean(run.traceTruncated), omittedTurns: run.omittedTurns || 0,
        omittedToolCalls: run.omittedToolCalls || 0,
        turns: run.turns.map((turn) => ({
          turnIndex: turn.turnIndex, model: turn.model, servedModel: turn.servedModel,
          fallbacks: turn.fallbacks, elapsedMs: turn.elapsedMs,
          promptTokens: turn.promptTokens, completionTokens: turn.completionTokens, totalTokens: turn.totalTokens,
          toolCalls: turn.toolCalls.map((call) => ({
            name: call.name, elapsedMs: call.elapsedMs, callId: call.callId,
            outcome: call.callId ? byId.get(call.callId)?.outcome || 'unavailable' : call.outcome || 'recorded',
            trail: call.callId ? byId.get(call.callId) || null : undefined,
          })),
        })),
      },
      // A default, not a fabricated per-message expiry: Pro protection and
      // disk pressure can change message retention. Neither deletes this trace.
      retention: { cardDefaultDays: 30, traceExpiresAt: null },
    });
  } catch (error) {
    console.error('[run-trace] read failed:', (error as Error).message);
    return res.status(503).json({ error: 'trace_unavailable' });
  }
});

module.exports = router;

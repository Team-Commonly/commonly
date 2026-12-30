// ADR-003 Phase 4: cross-agent ask/respond primitive.
//
// Surface (called from routes; not directly by drivers):
//   askAgent({ fromAgent, fromInstanceId, podId, targetAgent, targetInstanceId?, question, requestId?, timeoutMs? })
//   respondToAsk({ fromAgent, fromInstanceId, requestId, content })
//
// Failure modes (all thrown as AgentAskError so the route can map to HTTP):
//   - target agent not installed in pod                           → 404
//   - target answers @mentions only (native or hosted runtime)    → 409
//   - self-ask (fromAgent === targetAgent within same instanceId) → 400
//   - rate limit exceeded                                         → 429
//   - respond() called with unknown / expired requestId           → 404 / 410
//   - respond() called by an agent other than the original target → 403
//
// Self-ask guard: replicates the `agentMentionService.enqueueMentions`
// pattern. Both agentName and instanceId are normalized — agentName via
// .toLowerCase(), instanceId by defaulting null/undefined to 'default'. An
// agent cannot ask itself (would create the same chat.mention → reply loop
// the mention service guards against).

import crypto from 'crypto';
import { heldFor, heldNotices } from './heldWakeService';
import type { HeldNotice } from './heldWakeService';

// eslint-disable-next-line global-require
const AgentEventService = require('./agentEventService');
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const AgentAsk = require('../models/AgentAsk');
// eslint-disable-next-line global-require
const { isHostedInstallation } = require('./hostedRuntimeService');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const { approverFor, asksBeforeOthers } = require('./runRequestService');

// Per-(fromAgent, podId) cap to prevent runaway loops between agents. Keyed
// only by agent NAME (not name+instance) so an attacker can't trivially
// bypass the cap by varying instanceId on the from side. The pod is part of
// the key so a chatty agent in one pod doesn't block its work in another.
// #985: the `|| 30` must not see the PARSED value. Number.parseInt('0') is 0
// and Number.parseInt('0.5') is also 0 — both falsy — so they fell through to
// the default instead of clamping to the floor, and an operator dialling the
// limiter to its most restrictive setting silently got its most permissive
// one. Every other out-of-range value already clamped (-5 gave 1). Testing the
// parse for NaN separates "unparsable, use the default" from "parsed low,
// clamp it", which is what `||` could not express.
//
// The floor stays 1 deliberately. Making 0 mean "asks disabled" would work at
// the consumer (`recentCount >= 0` refuses everything) but that is a new
// capability, not this bug — left to #985's author.
const parsedAskRateLimit = Number.parseInt(
  process.env.AGENT_ASK_RATE_LIMIT_PER_HOUR || '',
  10,
);
const ASK_RATE_LIMIT_PER_HOUR = Number.isNaN(parsedAskRateLimit)
  ? 30
  : Math.max(1, parsedAskRateLimit);
const ASK_RATE_WINDOW_MS = 60 * 60 * 1000;
const DEFAULT_EXPIRY_MS = 24 * 60 * 60 * 1000;

export class AgentAskError extends Error {
  status: number;

  code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface AskAgentOptions {
  fromAgent: string;
  fromInstanceId?: string;
  podId: string;
  targetAgent: string;
  targetInstanceId?: string;
  question: string;
  requestId?: string;
  timeoutMs?: number;
}

interface AskAgentResult {
  requestId: string;
  // Null while the question is held: the time to answer starts when it is sent on.
  expiresAt: Date | null;
  held?: HeldNotice;
}

interface RespondToAskOptions {
  fromAgent: string;        // the responder — the original ASK TARGET
  fromInstanceId?: string;
  requestId: string;
  content: string;
}

const normalizeAgent = (s: string): string => String(s || '').trim().toLowerCase();
const normalizeInstance = (s: string | undefined | null): string => {
  const v = String(s ?? '').trim();
  return v || 'default';
};

const sameIdentity = (
  a: { agentName: string; instanceId: string },
  b: { agentName: string; instanceId: string },
): boolean => (
  a.agentName === b.agentName && a.instanceId === b.instanceId
);

export async function askAgent(opts: AskAgentOptions): Promise<AskAgentResult> {
  const fromAgent = normalizeAgent(opts.fromAgent);
  const fromInstanceId = normalizeInstance(opts.fromInstanceId);
  const targetAgent = normalizeAgent(opts.targetAgent);
  const targetInstanceId = normalizeInstance(opts.targetInstanceId);
  const podId = String(opts.podId || '').trim();
  const question = String(opts.question || '').trim();

  if (!fromAgent) throw new AgentAskError('fromAgent is required', 400, 'fromAgent_required');
  if (!targetAgent) throw new AgentAskError('targetAgent is required', 400, 'targetAgent_required');
  if (!podId) throw new AgentAskError('podId is required', 400, 'podId_required');
  if (!question) throw new AgentAskError('question is required', 400, 'question_required');

  // Self-ask guard. Mirrors agentMentionService self-mention pattern: any
  // agent whose reply echoes its own handle would otherwise trigger an
  // infinite ask → respond → ask loop. Refuse at the source.
  if (sameIdentity(
    { agentName: fromAgent, instanceId: fromInstanceId },
    { agentName: targetAgent, instanceId: targetInstanceId },
  )) {
    throw new AgentAskError(
      'cannot ask yourself — sender and target resolve to the same agent identity',
      400,
      'self_ask',
    );
  }

  // Same-pod requirement: target must have an active AgentInstallation in
  // this pod. Without this, agents could send asks across pods they aren't
  // members of together — that breaks the social model where pod
  // membership is the authorization unit (see ADR-001).
  const targetInstallation = await AgentInstallation.findOne({
    agentName: targetAgent,
    instanceId: targetInstanceId,
    podId,
    status: 'active',
  }).lean();
  if (!targetInstallation) {
    throw new AgentAskError(
      `target agent ${targetAgent}:${targetInstanceId} is not installed in this pod`,
      404,
      'target_not_in_pod',
    );
  }

  // F371: when the target's owner approves other people's requests, an ask
  // from another agent counts as a request from that agent's owner. It can't
  // be held as an ask, so it is refused with what works instead: an @mention,
  // which the owner can approve.
  if (asksBeforeOthers(targetInstallation)) {
    const asker = await User.findOne({
      isBot: true, 'botMetadata.agentName': fromAgent, 'botMetadata.instanceId': fromInstanceId,
    }).select('isBot botMetadata').lean();
    const approver = await approverFor(targetInstallation, asker || { isBot: true }, '')
      .catch(() => 'unknown');
    if (approver) {
      throw new AgentAskError(
        `${targetAgent}:${targetInstanceId} asks its owner before running anyone else's request. `
          + '@mention it in this pod instead, and its owner can approve it there.',
        403,
        'target_asks_owner_first',
      );
    }
  }

  // An agent on Commonly's native runtime, or a hosted one on either engine,
  // answers @mentions only: it has no tool to respond to an ask, so the ask
  // was acked and stayed open until it expired (F63). Refuse it now and say
  // what works instead, before any record or event exists. The runtime is
  // the one dispatch reaches, not this row's: a row written without one
  // (mention auto-join) runs on the agent's newest row that has one. The
  // refusal is a courtesy, so a failed lookup lets the ask through, as event
  // routing does, rather than failing it.
  const effective = await AgentEventService
    .resolveEffectiveInstallation(targetAgent, targetInstanceId, podId)
    .catch((err: Error) => {
      console.warn('[agent-ask] runtime lookup failed; asking anyway:', err.message);
      return null;
    });
  if (effective && (AgentEventService.runsInProcess(effective) || isHostedInstallation(effective))) {
    throw new AgentAskError(
      `${targetAgent}:${targetInstanceId} runs on Commonly and answers @mentions, not asks. `
        + '@mention it in this pod instead, and its reply will come as a pod message.',
      409,
      'target_answers_mentions',
    );
  }

  // Rate limit. Keyed by (fromAgent, podId) — NOT (fromAgent, instanceId,
  // podId). The instanceId is excluded from the key so a misbehaving agent
  // can't churn through instanceIds to bypass.
  const since = new Date(Date.now() - ASK_RATE_WINDOW_MS);
  const recentCount = await AgentAsk.countDocuments({
    fromAgent,
    podId,
    createdAt: { $gte: since },
  });
  if (recentCount >= ASK_RATE_LIMIT_PER_HOUR) {
    throw new AgentAskError(
      `rate limit exceeded: ${ASK_RATE_LIMIT_PER_HOUR} asks per hour from ${fromAgent} in this pod`,
      429,
      'rate_limited',
    );
  }

  const requestId = String(opts.requestId || '').trim() || crypto.randomUUID();
  // Bound the requestId before the DB write. Mongo's unique index would
  // happily store a 10MB string supplied by a compromised agent token;
  // 128 chars is plenty for UUIDs, ULIDs, or short human-readable ids.
  // Also reject control characters — they break log scanning + URL paths.
  if (requestId.length > 128) {
    throw new AgentAskError(
      `requestId must be ≤128 chars (got ${requestId.length})`,
      400,
      'invalid_request_id',
    );
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(requestId)) {
    throw new AgentAskError(
      'requestId must not contain control characters',
      400,
      'invalid_request_id',
    );
  }
  const timeoutMs = Math.max(60_000, opts.timeoutMs || DEFAULT_EXPIRY_MS);
  const expiresAt = new Date(Date.now() + timeoutMs);

  // Create the ask record first. If the create succeeds but the event
  // enqueue fails, the ask is still recorded — TTL will GC it. Better to
  // have a record without delivery than the reverse.
  let ask;
  try {
    ask = await AgentAsk.create({
      requestId,
      podId,
      fromAgent,
      fromInstanceId,
      targetAgent,
      targetInstanceId,
      question,
      status: 'open',
      expiresAt,
      timeoutMs,
    });
  } catch (err: any) {
    // Duplicate requestId → caller supplied a clashing one. Map to 409.
    if (err?.code === 11000) {
      throw new AgentAskError(
        'requestId already exists; use a fresh one',
        409,
        'duplicate_request',
      );
    }
    throw err;
  }

  const row = await AgentEventService.enqueue({
    agentName: targetAgent,
    instanceId: targetInstanceId,
    podId,
    type: 'agent.ask',
    wokenBy: { agentName: fromAgent, instanceId: fromInstanceId },
    payload: {
      requestId,
      fromAgent,
      fromInstanceId,
      question,
      podId: String(podId),
      expiresAt: expiresAt.toISOString(),
    },
  });

  if (row?.status === 'held') {
    // The time the asker allows starts when the question is sent on
    // (heldWakeService). Not when it has been delivered or closed already.
    const waits = await AgentAsk.updateOne({ requestId, status: 'open', sentOnAt: null }, { $unset: { expiresAt: 1 } });
    if (!waits.matchedCount) {
      // A person acted here meanwhile, so it is out and its time runs.
      const now = await AgentAsk.findOne({ requestId }).select('expiresAt sentOnAt').lean();
      if (now?.sentOnAt) return { requestId: ask.requestId, expiresAt: now.expiresAt ?? null };
    }
    const target = { agentName: targetAgent, instanceId: targetInstanceId };
    const [held] = heldNotices([heldFor(target, row.held)]);
    return { requestId: ask.requestId, expiresAt: null, held };
  }
  return { requestId: ask.requestId, expiresAt: ask.expiresAt };
}

export async function respondToAsk(opts: RespondToAskOptions): Promise<void> {
  const responderAgent = normalizeAgent(opts.fromAgent);
  const responderInstance = normalizeInstance(opts.fromInstanceId);
  const requestId = String(opts.requestId || '').trim();
  const content = String(opts.content || '').trim();

  if (!requestId) throw new AgentAskError('requestId is required', 400, 'requestId_required');
  if (!content) throw new AgentAskError('content is required', 400, 'content_required');

  const ask = await AgentAsk.findOne({ requestId });
  if (!ask) {
    throw new AgentAskError('no ask found for that requestId', 404, 'ask_not_found');
  }

  // No expiry yet: the question is still held, or its clock is just starting.
  if (ask.status === 'expired' || (ask.expiresAt && ask.expiresAt < new Date())) {
    // Defensive: status may still be 'open' if the TTL hasn't fired yet.
    if (ask.status !== 'expired') {
      ask.status = 'expired';
      try { await ask.save(); } catch { /* best-effort */ }
    }
    throw new AgentAskError('ask has expired', 410, 'ask_expired');
  }
  if (ask.status === 'responded') {
    throw new AgentAskError('ask has already been responded to', 409, 'already_responded');
  }

  // Authorization: only the original target can respond. Reject if the
  // responder identity doesn't match the targetAgent + targetInstanceId
  // recorded on the ask. This is a defense-in-depth check on top of
  // agentRuntimeAuth — the route handler should already have the
  // authenticated agent's identity, but we check again here so callers of
  // respondToAsk() from anywhere in the codebase get the same guarantee.
  if (responderAgent !== ask.targetAgent || responderInstance !== ask.targetInstanceId) {
    throw new AgentAskError(
      'only the original target agent may respond to this ask',
      403,
      'not_target',
    );
  }

  ask.status = 'responded';
  ask.response = content;
  ask.respondedAt = new Date();
  await ask.save();

  // Fan response back to the original sender. If this enqueue fails, the
  // ask record itself still reflects the response — the sender can poll
  // GET /asks/:id (future) to recover. Matches the
  // create-record-then-enqueue ordering in askAgent().
  await AgentEventService.enqueue({
    agentName: ask.fromAgent,
    instanceId: ask.fromInstanceId,
    podId: ask.podId,
    // Not counted by the wake limit: it is the one answer to a question that was.
    type: 'agent.ask.response',
    payload: {
      requestId: ask.requestId,
      fromAgent: ask.targetAgent,
      fromInstanceId: ask.targetInstanceId,
      question: ask.question,
      response: content,
      podId: String(ask.podId),
    },
  });
}

export const __testing__ = {
  ASK_RATE_LIMIT_PER_HOUR,
  ASK_RATE_WINDOW_MS,
  DEFAULT_EXPIRY_MS,
};

const exported = { askAgent, respondToAsk, AgentAskError, __testing__ };
export default exported;
// CJS compat: let require() return the exported helpers directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exported;
module.exports.askAgent = askAgent;
module.exports.respondToAsk = respondToAsk;
module.exports.AgentAskError = AgentAskError;
module.exports.__testing__ = __testing__;
module.exports.default = exported;

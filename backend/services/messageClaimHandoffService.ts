/**
 * One-seat recovery for ADR-018's claim-then-decline path.
 *
 * A wake-on-message fan-out has already delivered one event per opted-in
 * installation. If the winner declines — or refuses, because its own route
 * refused the turn — those other deliveries have normally stood down and
 * acknowledged. Re-enqueueing the entire fan-out would make every seat race
 * again; doing nothing makes the human's message disappear.
 *
 * Instead, reuse one of the original, human-authored wake payloads and enqueue
 * it for the next distinct seat only. `message_claims.declined_by` makes the
 * chain finite: every seat that actually declines or refuses is excluded from
 * every later handoff, including across a CLI wrapper and the native runtime.
 *
 * F842: a message that named nobody goes to one agent first, and the others get
 * it as a digest. When that agent doesn't answer, the pod's host is asked first,
 * then the same chain of listeners as before.
 */
import { hostedRunsNative } from './hostedEngine';
import { agentReach } from './neverConnectedMentionService';
import { HEARD_FIRST } from './unnamedMessage';
import type { UnansweredReason } from './askFallbackService';

// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const User = require('../models/User');

// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const AgentEvent = require('../models/AgentEvent');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const AgentEventService = require('./agentEventService');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const MessageClaimService = require('./messageClaimService');

type HandoffResult = {
  queued: boolean;
  agentName?: string;
  instanceId?: string;
  reason?: 'no_remaining_wake_target' | 'enqueue_failed';
};

const identityKey = (agentName: unknown, instanceId: unknown): string => (
  // agentName is canonicalized by both Mongo schemas and the claim service;
  // instanceId is not. Lowercasing it here would make `seat:Blue` from the
  // PostgreSQL decline history fail to exclude the `Blue` Mongo installation,
  // reopening a decline loop for a mixed-case instance id.
  `${String(agentName || '').toLowerCase()}:${String(instanceId || 'default')}`
);

/** Never connected, or its computer stopped checking in: it would hold the message unread. */
const cannotHear = async (podId: string, agentName: string, instanceId: string): Promise<boolean> => {
  try {
    const reach = await agentReach({ podId, agentName, instanceId });
    return reach?.state === 'never-connected' || reach?.state === 'gone-dark';
  } catch {
    // Unknown never counts as unreachable.
    return false;
  }
};

/**
 * Re-offer one human wake to the next original target that has not declined.
 * Old events without `senderIsHuman` deliberately do not qualify: treating an
 * unknown sender as human would turn a compatibility gap into an agent loop.
 */
async function enqueueNextDeclineHandoff({
  messageId,
  podId,
  declinedBy,
}: {
  messageId: string;
  podId: string;
  declinedBy: string[];
}): Promise<HandoffResult> {
  const sourceEvents = await AgentEvent.find({
    podId,
    type: 'message.posted',
    'payload.messageId': String(messageId),
    'payload.wakeOnMessage': true,
    'payload.senderIsHuman': true,
    'payload.claimHandoff': { $exists: false },
  }).sort({ createdAt: 1, _id: 1 }).lean();

  const declined = new Set((declinedBy || []).map(String));
  const seen = new Set<string>();
  for (const sourceEvent of sourceEvents) {
    const agentName = String(sourceEvent.agentName || '').toLowerCase();
    const instanceId = String(sourceEvent.instanceId || 'default');
    const key = identityKey(agentName, instanceId);
    if (!agentName || declined.has(key) || seen.has(key)) continue;
    seen.add(key);

    // An original wake is evidence that this seat once opted in. Recheck the
    // live installation before re-offering: a user who turned wake-off (or
    // uninstalled the seat) while the first agent was thinking must not be
    // resurrected by an old event payload.
    const installation = await AgentInstallation.findOne({
      agentName,
      instanceId,
      podId,
      status: 'active',
      'config.wakeOnMessage.enabled': true,
    }).lean();
    // A hosted agent takes no ambient wake: the row would be acked with no turn.
    if (!installation || hostedRunsNative(installation)) continue;
    if (await cannotHear(podId, agentName, instanceId)) continue;

    const { unnamed: _unnamed, ...payload } = (sourceEvent.payload && typeof sourceEvent.payload === 'object')
      ? sourceEvent.payload
      : {};
    try {
      // A digest row holds a 500-character preview. The agent asked to answer
      // reads the whole message.
      if (sourceEvent.deliveryMode === 'digest' && typeof payload.rawContent === 'string') {
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const { ambientWakeContent } = require('./agentMentionService') as typeof import('./agentMentionService');
        payload.content = ambientWakeContent(podId, agentName, payload);
      }
      await AgentEventService.enqueue({
        agentName,
        instanceId,
        podId,
        type: 'message.posted',
        payload: {
          ...payload,
          claimHandoff: { attempt: declined.size },
        },
      });
      return { queued: true, agentName, instanceId };
    } catch (err) {
      console.warn('[message-claim] handoff enqueue failed', {
        agent: key,
        messageId,
        error: (err as Error).message,
      });
      return { queued: false, reason: 'enqueue_failed' };
    }
  }

  return { queued: false, reason: 'no_remaining_wake_target' };
}

type UnnamedRow = {
  _id: unknown; agentName?: string; instanceId?: string; podId?: unknown; payload?: Record<string, unknown>;
};

/**
 * Pass an unnamed message on after the agent that heard it first didn't answer:
 * to the pod's host, else to the next listener.
 */
const passRowOn = async (
  row: UnnamedRow, reason: UnansweredReason, declinedBy: string[], label?: string,
): Promise<HandoffResult> => {
  const podId = String(row.podId);
  const payload = row.payload || {};
  const agentName = String(row.agentName || '').toLowerCase();
  const instanceId = String(row.instanceId || 'default');
  try {
    /* eslint-disable global-require, @typescript-eslint/no-require-imports */
    const { handOffToHost, HOST_AGENT_NAME } = require('./askFallbackService') as typeof import('./askFallbackService');
    const { isOnlyPerson } = require('./unnamedListenerService') as typeof import('./unnamedListenerService');
    const AgentIdentityService = require('./agentIdentityService');
    /* eslint-enable global-require, @typescript-eslint/no-require-imports */
    // Already with the host: a turn can fail again after it was passed on.
    if (await AgentEvent.exists({
      podId, 'payload.messageId': String(payload.messageId), 'payload.handoffFrom': `${agentName}:${instanceId}`.toLowerCase(),
    })) return { queued: true, agentName: HOST_AGENT_NAME };
    const [sender, pod, agent] = await Promise.all([
      User.findById(payload.userId).select('isBot botMetadata').lean() as Promise<{ isBot?: boolean; botMetadata?: unknown } | null>,
      Pod.findById(podId).select('members').lean() as Promise<{ members?: unknown[] } | null>,
      label ? null : User.findOne({
        isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId,
      }).select('username botMetadata').lean(),
    ]);
    const hostKey = await handOffToHost({
      podId,
      from: { agentName, instanceId },
      label: label || AgentIdentityService.resolveAgentDisplayLabel(agent, agentName),
      reason,
      payload,
      storedPayload: payload,
      sender,
      excludeKeys: new Set(declinedBy.map((key) => key.toLowerCase())),
      forSomeoneElse: !await isOnlyPerson(pod?.members, String(payload.userId)),
    });
    if (hostKey) {
      const [host, hostInstance] = hostKey.split(':');
      return { queued: true, agentName: host, instanceId: hostInstance };
    }
  } catch (err) {
    console.warn('[unnamed-message] host not asked, trying the other listeners:', (err as Error).message);
  }
  return enqueueNextDeclineHandoff({ messageId: String(payload.messageId), podId, declinedBy });
};

const heardFirstRow = async (options: {
  messageId: string; podId: string; agentName: string; instanceId?: string;
}): Promise<UnnamedRow | null> => {
  try {
    return await AgentEvent.findOne({
      podId: options.podId,
      agentName: String(options.agentName).toLowerCase(),
      instanceId: options.instanceId || 'default',
      type: { $in: ['chat.mention', 'message.posted'] },
      'payload.messageId': String(options.messageId),
      'payload.unnamed': { $in: HEARD_FIRST },
    }).lean() as UnnamedRow | null;
  } catch (err) {
    console.warn('[unnamed-message] first listener lookup failed:', (err as Error).message);
    return null;
  }
};

/**
 * F842: the native runtime's own agent heard an unnamed message first and isn't
 * answering it. Its claim is let go before anyone else is asked, or they would
 * stand down on it. True when somebody else has the message now.
 */
async function passUnnamedOn({
  messageId, podId, agentName, instanceId = 'default', label, reason, claimHeld,
}: {
  messageId: string;
  podId: string;
  agentName: string;
  instanceId?: string;
  label?: string;
  reason: UnansweredReason;
  claimHeld: boolean;
}): Promise<boolean> {
  const row = await heardFirstRow({ messageId, podId, agentName, instanceId });
  let declinedBy = [identityKey(agentName, instanceId)];
  if (claimHeld) {
    const released = await MessageClaimService.release({
      messageId, agentName, instanceId, outcome: reason === 'silent' ? 'declined' : 'refused', reason,
    });
    if (released?.released) declinedBy = [...new Set([...declinedBy, ...(released.declinedBy || [])])];
    // The lease ran out during the turn. Whoever took the message since has it.
    else if ((await MessageClaimService.holder(messageId))?.claimed) return true;
  }
  return row ? (await passRowOn(row, reason, declinedBy, label)).queued : false;
}

/** An agent on someone's computer that is checking in takes a wake within seconds. */
const UNHEARD_AFTER_MS = 60 * 1000;
const UNHEARD_WINDOW_MS = 30 * 60 * 1000;

/**
 * F842: an agent on a computer was picked to hear an unnamed message first and
 * hasn't taken it. Everyone else has it as a digest, so nobody would answer.
 * The wake becomes a digest row for that agent, in one conditional write (a
 * poll that takes it first wins, and so does one of two replicas), and the
 * message is passed on. With nobody to pass it to, the wake is put back.
 */
async function passOnUnheard(now: Date = new Date()): Promise<{ due: number; passedOn: number }> {
  const waiting = {
    type: 'message.posted',
    status: 'pending',
    // A redelivered row was taken once, and that turn may still be answering.
    attempts: 0,
    deliveryMode: 'wake',
    'payload.unnamed': { $in: HEARD_FIRST },
  };
  const rows = await AgentEvent.find({
    ...waiting,
    createdAt: { $lte: new Date(now.getTime() - UNHEARD_AFTER_MS), $gte: new Date(now.getTime() - UNHEARD_WINDOW_MS) },
  }).sort({ createdAt: 1 }).limit(100).lean() as UnnamedRow[];
  let passedOn = 0;
  for (const row of rows) {
    const payload = row.payload || {};
    try {
      // eslint-disable-next-line no-await-in-loop -- one hand-off at a time; this is rare
      const taken = await AgentEvent.updateOne({ ...waiting, _id: row._id }, {
        $set: {
          deliveryMode: 'digest',
          'payload.content': String(payload.rawContent || '').replace(/\s+/g, ' ').slice(0, 500),
        },
        $unset: { 'payload.unnamed': 1 },
      });
      if (!taken?.modifiedCount) continue;
      const declinedBy = [identityKey(row.agentName, row.instanceId)];
      // eslint-disable-next-line no-await-in-loop
      const result = await passRowOn(row, 'not-picked-up', declinedBy)
        .catch((): HandoffResult => ({ queued: false, reason: 'enqueue_failed' }));
      if (result.queued) {
        passedOn += 1;
      } else {
        // eslint-disable-next-line no-await-in-loop
        await AgentEvent.updateOne({ _id: row._id, status: 'pending', deliveryMode: 'digest' }, {
          $set: { deliveryMode: 'wake', 'payload.content': payload.content, 'payload.unnamed': payload.unnamed },
        });
      }
    } catch (err) {
      console.warn('[unnamed-message] unheard wake not passed on:', (err as Error).message);
    }
  }
  return { due: rows.length, passedOn };
}

/**
 * Release a claim and, for an explicit human-message decline OR refusal,
 * advance it to one remaining original wake target. `completed` is deliberately
 * terminal and the omitted outcome retains legacy DELETE semantics for older
 * drivers and failure paths that must still be eligible for normal event
 * redelivery.
 *
 * The human check is NOT repeated here: `enqueueNextDeclineHandoff` selects its
 * source events with `payload.senderIsHuman: true`, so a refusal on an
 * agent-authored wake finds nothing to re-offer and is terminal by that fact.
 * That is deliberate — one definition of "human wake" in the kernel, in the
 * place that holds the evidence, rather than one per routing site.
 */
async function release(options: {
  messageId: string;
  agentName: string;
  instanceId?: string;
  outcome?: 'declined' | 'completed' | 'refused';
  reason?: string;
  status?: number;
}): Promise<Record<string, unknown>> {
  const result = await MessageClaimService.release(options);
  const handoffOutcome = options.outcome === 'declined' || options.outcome === 'refused';
  if (!result?.released || !handoffOutcome || !result.podId) return result;

  try {
    const messageId = String(options.messageId);
    const podId = String(result.podId);
    const declinedBy = Array.isArray(result.declinedBy) ? result.declinedBy : [];
    const first = await heardFirstRow({ ...options, messageId, podId });
    const handoff = first
      ? await passRowOn(first, options.outcome === 'declined' ? 'silent' : 'failed', declinedBy)
      : await enqueueNextDeclineHandoff({ messageId, podId, declinedBy });
    return { ...result, handoff };
  } catch (err) {
    // A release must remain successful even if Mongo is unavailable: holding a
    // 90-second typing indicator is worse than missing a best-effort handoff.
    // The structured result makes the loss observable to the caller and logs.
    console.warn('[message-claim] handoff lookup failed:', (err as Error).message);
    return { ...result, handoff: { queued: false, reason: 'enqueue_failed' } };
  }
}

module.exports = {
  release,
  enqueueNextDeclineHandoff,
  passUnnamedOn,
  passOnUnheard,
};
export {};

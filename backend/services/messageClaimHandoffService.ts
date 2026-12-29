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
 * it as a digest. When that agent doesn't take it or its turn fails, the pod's
 * host is asked first, then the same chain of listeners as before. A message that
 * was nobody's in particular went to one listener, so it skips the host and goes
 * to the next, and so does one about a hosted agent's own task or PR. The next
 * listener is watched like the first one, and its event carries who was asked
 * already, because an agent needn't claim a message.
 *
 * An agent that ran and chose to say nothing ends it there: in the channel its
 * silence is the answer, or "ok, thanks" would start every agent in the pod one
 * after another. It can @mention the one that should answer. Only a thread, where
 * every listener that follows it woke, keeps the second pass of ADR-018 D6.1.
 */
import { hostedRunsNative } from './hostedEngine';
import { newestCarriedAt } from './mentionCoalesce';
import { agentReach } from './neverConnectedMentionService';
import {
  CANT_RUN_REASONS, EMPTY_TURN_REASON, HEARD_FIRST, heardItFirst, passesToListener, unansweredBecause, type UnnamedVia,
} from './unnamedMessage';
import { rowsPostedSince } from './unansweredMentionService';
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
  reason?: 'no_remaining_wake_target' | 'enqueue_failed' | 'left_to_ending';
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
 *
 * `from` is the agent that didn't answer. With it, the next one is watched too
 * (F842), because in the channel nobody else has the message. In a thread every
 * listener that follows it woke, so the re-offer there stays as it was.
 */
async function enqueueNextDeclineHandoff({
  messageId,
  podId,
  declinedBy,
  from,
}: {
  messageId: string;
  podId: string;
  declinedBy: string[];
  from?: string;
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
        payload.content = ambientWakeContent(podId, agentName, payload, Boolean(from) && !payload.threadRootId);
      }
      await AgentEventService.enqueue({
        agentName,
        instanceId,
        podId,
        type: 'message.posted',
        payload: {
          ...payload,
          ...(from && !payload.threadRootId
            ? { unnamed: 'listener' satisfies UnnamedVia, claimHandoff: { attempt: declined.size, from, asked: [...declined] } }
            : { claimHandoff: { attempt: declined.size } }),
        },
      });
      // Its digest copy would tell it about the same message again.
      if (sourceEvent.deliveryMode === 'digest') {
        await AgentEvent.updateOne(
          { _id: sourceEvent._id, status: 'pending', deliveryMode: 'digest' },
          { $set: { status: 'acked', deliveredAt: new Date() } },
        ).catch((err: Error) => console.warn('[message-claim] digest copy not settled:', err.message));
      }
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
  _id: unknown; agentName?: string; instanceId?: string; podId?: unknown; createdAt?: unknown; attempts?: number;
  payload?: Record<string, unknown>; delivery?: { outcome?: string; reason?: string };
};

/**
 * Whether the agent has posted, where an answer would sit, since this message
 * arrived. A turn can fail after its answer went out, and a wake can come back
 * after one. Unknown reads as no answer: a person answered twice is better off
 * than one nobody answers.
 */
const alreadyAnswered = async (row: UnnamedRow): Promise<boolean> => {
  try {
    const posted = await rowsPostedSince(String(row.agentName || ''), String(row.instanceId || 'default'), [{
      _id: row._id, podId: String(row.podId), since: newestCarriedAt(row.createdAt, row.payload), payload: row.payload,
    }], { answersOnly: true });
    return posted.has(String(row._id));
  } catch (err) {
    console.warn('[unnamed-message] earlier answer not looked up:', (err as Error).message);
    return false;
  }
};

/**
 * Whether the agent reacted to the message. A reaction closes a wake (F550): it
 * is the whole answer to a "thanks", and its driver can only report that nothing
 * was printed.
 */
const reactedTo = async (row: UnnamedRow): Promise<boolean> => {
  try {
    /* eslint-disable global-require, @typescript-eslint/no-require-imports */
    const MessageReaction = require('../models/pg/MessageReaction');
    const AgentIdentityService = require('./agentIdentityService');
    /* eslint-enable global-require, @typescript-eslint/no-require-imports */
    const agent = await User.findOne({
      isBot: true,
      'botMetadata.agentName': AgentIdentityService.resolveAgentType(String(row.agentName || '')),
      'botMetadata.instanceId': String(row.instanceId || 'default'),
    }).select('_id').lean() as { _id: unknown } | null;
    return Boolean(agent) && await MessageReaction.hasReactionBy(String(row.payload?.messageId), String(agent?._id));
  } catch (err) {
    console.warn('[unnamed-message] reaction not looked up:', (err as Error).message);
    return false;
  }
};

/**
 * Pass an unnamed message on after the agent that heard it first couldn't answer
 * it: to the pod's host, else to the next listener. Every way of failing comes
 * through here, so this is where a message is kept from being passed on twice.
 */
const passRowOn = async (
  row: UnnamedRow, reason: UnansweredReason, declinedBy: string[], label?: string,
): Promise<HandoffResult> => {
  const podId = String(row.podId);
  // The mark is about this row's own turn, not the next agent's.
  const { endingChecked: _endingChecked, ...payload } = row.payload || {};
  const agentName = String(row.agentName || '').toLowerCase();
  const instanceId = String(row.instanceId || 'default');
  const from = identityKey(agentName, instanceId);
  // An agent that never claimed the message isn't in the claim's own history.
  const askedBefore = (payload.claimHandoff as { asked?: string[] } | undefined)?.asked || [];
  const next = {
    messageId: String(payload.messageId), podId, from, declinedBy: [...new Set([...askedBefore, ...declinedBy, from])],
  };
  let hostFailed = false;
  try {
    /* eslint-disable global-require, @typescript-eslint/no-require-imports */
    const { handOffToHost, HOST_AGENT_NAME } = require('./askFallbackService') as typeof import('./askFallbackService');
    const { isOnlyPerson } = require('./unnamedListenerService') as typeof import('./unnamedListenerService');
    const AgentIdentityService = require('./agentIdentityService');
    /* eslint-enable global-require, @typescript-eslint/no-require-imports */
    // Already with the host or the next listener: a turn can fail again after it
    // was passed on, and a refused claim is followed by the event's own ack.
    if (await AgentEvent.exists({
      podId,
      'payload.messageId': String(payload.messageId),
      $or: [
        { 'payload.handoffFrom': `${agentName}:${instanceId}`.toLowerCase() },
        { 'payload.claimHandoff.from': from },
      ],
    })) return { queued: true, agentName: HOST_AGENT_NAME };
    // Nor is a message this agent was named in, or that everybody heard, the host's.
    if (passesToListener(payload) || !heardItFirst(payload)) return await enqueueNextDeclineHandoff(next);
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
      excludeKeys: new Set(next.declinedBy.map((key) => key.toLowerCase())),
      forSomeoneElse: !await isOnlyPerson(pod?.members, String(payload.userId)),
    });
    if (hostKey) {
      const [host, hostInstance] = hostKey.split(':');
      return { queued: true, agentName: host, instanceId: hostInstance };
    }
  } catch (err) {
    hostFailed = true;
    console.warn('[unnamed-message] host not asked, trying the other listeners:', (err as Error).message);
  }
  const result = await enqueueNextDeclineHandoff(next);
  // Nobody was asked, but somebody could be: not the same as nobody being left.
  return hostFailed && !result.queued ? { queued: false, reason: 'enqueue_failed' } : result;
};

/** In a thread every listener that follows it woke on the message. */
const inThread = async (podId: string, messageId: string): Promise<boolean> => Boolean(await AgentEvent.exists({
  podId, 'payload.messageId': messageId, 'payload.threadRootId': { $nin: [null, ''] },
}));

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
 * F842: the native runtime's own agent heard an unnamed message first and can't
 * answer it. Its claim is let go before anyone else is asked, or they would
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
      messageId, agentName, instanceId, outcome: 'refused', reason,
    });
    if (released?.released) declinedBy = [...new Set([...declinedBy, ...(released.declinedBy || [])])];
    // The lease ran out during the turn. Whoever took the message since has it.
    else if ((await MessageClaimService.holder(messageId))?.claimed) return true;
  }
  return row ? (await passRowOn(row, reason, declinedBy, label)).queued : false;
}

/**
 * Another agent woke on this message, or was asked by one that did, and has it
 * still, answered it, or chose to say nothing (unansweredBecause). One this agent
 * passed it to is passRowOn's to find.
 */
const withAnotherAgent = async (row: UnnamedRow, messageId: string): Promise<boolean> => Boolean(await AgentEvent.exists({
  _id: { $ne: row._id },
  podId: row.podId,
  'payload.messageId': messageId,
  'payload.claimHandoff.from': { $ne: identityKey(row.agentName, row.instanceId) },
  deliveryMode: { $ne: 'digest' },
  $or: [
    { status: { $in: ['pending', 'delivered'] } },
    { 'delivery.outcome': { $in: ['posted', 'acknowledged'] } },
    { 'delivery.outcome': 'no_action', 'delivery.reason': { $in: [null, 'silent_or_empty'] } },
  ],
}));

/** Its turn is over and nothing came of it: whoever is asked next can claim the message. */
const recordTurnEnded = async (row: UnnamedRow, messageId: string): Promise<string[]> => {
  try {
    return await MessageClaimService.recordPassedOn({
      messageId, podId: String(row.podId), agentName: String(row.agentName || ''), instanceId: row.instanceId, turnEnded: true,
    }) || [];
  } catch (err) {
    console.warn('[unnamed-message] ended turn not recorded on the claim:', (err as Error).message);
    return [];
  }
};

/**
 * F842: an agent that has a message from the channel couldn't answer it, as far as
 * its event says (unansweredBecause). The one that heard it first may never have
 * claimed it: an SDK or webhook agent doesn't have to. Any other is judged when an
 * agent let the claim go, itself included, when it can't run at all, or when its
 * turn ran and printed nothing. Then nobody is asked while another agent has the
 * message, or after one answered or chose to say nothing. True when somebody else
 * has it now. Throws when somebody could be asked but the event couldn't be saved,
 * so that false always means nobody else is to be asked.
 */
async function passFailedOn(
  row: UnnamedRow, reason: 'failed' | 'not-picked-up', delivery: UnnamedRow['delivery'] = row.delivery,
): Promise<boolean> {
  const messageId = String(row.payload?.messageId);
  const self = identityKey(row.agentName, row.instanceId);
  // Whoever holds the message is answering it, another turn of this agent too.
  if ((await MessageClaimService.holder(messageId))?.claimed) return false;
  const letGoBy = await MessageClaimService.letGoBy(messageId);
  const letGo = letGoBy.includes(self);
  // An agent that can't run, and says so in the pod, refuses its claim, when it has
  // one, and settles the event as an error. That line isn't an answer.
  const cantRun = delivery?.outcome === 'error' && (letGo || CANT_RUN_REASONS.includes(String(delivery.reason)));
  const heardWithOthers = !heardItFirst(row.payload);
  if (heardWithOthers) {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { ownAgentFirstOn } = require('./unnamedListenerService') as typeof import('./unnamedListenerService');
    if (!ownAgentFirstOn()) return false;
    if (!letGoBy.length && !cantRun && delivery?.reason !== EMPTY_TURN_REASON) return false;
  }
  if (!cantRun && await alreadyAnswered(row)) return false;
  // Not after a turn that failed, or a reply that was held: there was more to say.
  if (delivery?.outcome === 'no_action' && await reactedTo(row)) return false;
  // Before the others are looked at: when one of them fails next, this one has had
  // its turn.
  const hadIt = letGo ? letGoBy : [...letGoBy, ...await recordTurnEnded(row, messageId)];
  if (heardWithOthers && await withAnotherAgent(row, messageId)) return false;
  const result = await passRowOn(row, reason, hadIt);
  if (result.reason === 'enqueue_failed') throw new Error('the next agent could not be asked');
  return result.queued;
}

/** An agent on someone's computer that is checking in takes a wake within seconds. */
const UNHEARD_AFTER_MS = 60 * 1000;
const UNHEARD_WINDOW_MS = 30 * 60 * 1000;

/** A wake its agent hasn't taken, or took and lost: the event is waiting again. */
const passWaitingOn = async (now: Date): Promise<{ due: number; passedOn: number }> => {
  const waiting = {
    type: 'message.posted',
    status: 'pending',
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
      /* eslint-disable no-await-in-loop -- one hand-off at a time; this is rare */
      // A row that was taken before came back because its turn stopped reporting.
      // That turn may have answered first, or still hold the message.
      if ((await MessageClaimService.holder(String(payload.messageId)))?.claimed) continue;
      if (Number(row.attempts) > 0 && await alreadyAnswered(row)) continue;
      const taken = await AgentEvent.updateOne({ ...waiting, _id: row._id }, {
        $set: {
          deliveryMode: 'digest',
          'payload.content': String(payload.rawContent || '').replace(/\s+/g, ' ').slice(0, 500),
        },
        $unset: { 'payload.unnamed': 1 },
      });
      if (!taken?.modifiedCount) continue;
      const declinedBy = [identityKey(row.agentName, row.instanceId)];
      // It may still have the message in hand on a computer that was asleep, and
      // wake up after the next agent has answered. Before that agent is asked, or
      // its claim could end first.
      if (Number(row.attempts) > 0) {
        await MessageClaimService.recordPassedOn({
          messageId: String(payload.messageId), podId: String(row.podId), agentName: String(row.agentName || ''), instanceId: row.instanceId,
        }).catch((err: Error) => console.warn('[unnamed-message] earlier turn not recorded on the claim:', err.message));
      }
      const result = await passRowOn(row, 'not-picked-up', declinedBy)
        .catch((): HandoffResult => ({ queued: false, reason: 'enqueue_failed' }));
      if (result.queued) {
        passedOn += 1;
      } else {
        await AgentEvent.updateOne({ _id: row._id, status: 'pending', deliveryMode: 'digest' }, {
          $set: { deliveryMode: 'wake', 'payload.content': payload.content, 'payload.unnamed': payload.unnamed },
        });
      }
      /* eslint-enable no-await-in-loop */
    } catch (err) {
      console.warn('[unnamed-message] unheard wake not passed on:', (err as Error).message);
    }
  }
  return { due: rows.length, passedOn };
};

/**
 * A wake whose agent said it couldn't answer is passed on when it says so
 * (agentEventService). This judges it once more, in case the server stopped in
 * between, or somebody still held the message then. When the judging itself fails,
 * or the next agent couldn't be asked, the next run tries again, for as long as the
 * message is in the window. That can't ask anybody twice: passRowOn looks for the
 * event of an earlier hand-over first.
 */
const passEndedOn = async (now: Date): Promise<{ due: number; passedOn: number }> => {
  const unchecked = { 'payload.endingChecked': { $ne: true } };
  const rows = await AgentEvent.find({
    // An agent that settles its own events hears an unnamed message as a post. A
    // turn the server ran is judged when it ends (acknowledge marks it).
    type: 'message.posted',
    ...unchecked,
    status: 'acked',
    deliveryMode: 'wake',
    createdAt: { $gte: new Date(now.getTime() - UNHEARD_WINDOW_MS) },
    // Set again by the acknowledgement.
    deliveredAt: { $lte: new Date(now.getTime() - UNHEARD_AFTER_MS) },
    'delivery.outcome': { $in: ['no_action', 'skipped', 'error'] },
    'payload.unnamed': { $in: HEARD_FIRST },
  }).sort({ createdAt: 1 }).limit(100).lean() as UnnamedRow[];
  let passedOn = 0;
  for (const row of rows) {
    // Marked by this run, so only this one may take the mark off again.
    let marked = false;
    /* eslint-disable no-await-in-loop -- one hand-off at a time; this is rare */
    try {
      // A turn that is still working on it renews its claim.
      if ((await MessageClaimService.holder(String(row.payload?.messageId)))?.claimed) continue;
      const taken = await AgentEvent.updateOne({ _id: row._id, ...unchecked }, { $set: { 'payload.endingChecked': true } });
      marked = Boolean(taken?.modifiedCount);
      const because = unansweredBecause(row.delivery);
      if (marked && because && await passFailedOn(row, because)) passedOn += 1;
    } catch (err) {
      console.warn('[unnamed-message] failed wake not passed on:', (err as Error).message);
      if (marked) {
        await AgentEvent.updateOne({ _id: row._id }, { $unset: { 'payload.endingChecked': 1 } })
          .catch((unmarkErr: Error) => console.warn('[unnamed-message] failed wake won\'t be tried again:', unmarkErr.message));
      }
    }
    /* eslint-enable no-await-in-loop */
  }
  return { due: rows.length, passedOn };
};

/**
 * F842: an agent on a computer, or behind a webhook, was picked to hear an
 * unnamed message first and didn't take it, or couldn't answer it. Everyone else
 * has it as a digest, so nobody would. A wake it never took becomes a digest row
 * for that agent, in one conditional write (a poll that takes it first wins, and
 * so does one of two replicas), and the message is passed on. With nobody to pass
 * it to, the wake is put back.
 */
async function passOnUnheard(now: Date = new Date()): Promise<{ due: number; passedOn: number }> {
  const waiting = await passWaitingOn(now);
  const ended = await passEndedOn(now);
  return { due: waiting.due + ended.due, passedOn: waiting.passedOn + ended.passedOn };
}

/**
 * Release a claim and, for a refusal of a human message, advance it to one
 * remaining original wake target. A decline does the same in a thread; in the
 * channel the event's own ending decides (F842). `completed` is deliberately terminal
 * and the omitted outcome retains legacy DELETE semantics for older drivers and
 * failure paths that must still be eligible for normal event redelivery.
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
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { ownAgentFirstOn } = require('./unnamedListenerService') as typeof import('./unnamedListenerService');
  const result = await MessageClaimService.release(options);
  const handoffOutcome = options.outcome === 'declined' || options.outcome === 'refused';
  if (!result?.released || !handoffOutcome || !result.podId) return result;

  try {
    const messageId = String(options.messageId);
    const podId = String(result.podId);
    const declinedBy = Array.isArray(result.declinedBy) ? result.declinedBy : [];
    const first = await heardFirstRow({ ...options, messageId, podId });
    // Only the event's own ending, which follows, tells a chosen silence from a
    // reply that was empty or left out: the CLI declines an empty one too, and
    // refuses one the server took a bare NO_REPLY out of (passFailedOn).
    if ((options.outcome === 'declined' || options.reason === 'delivery-refused')
      && (first || (ownAgentFirstOn() && !await inThread(podId, messageId)))) {
      return { ...result, handoff: { queued: false, reason: 'left_to_ending' } };
    }
    const handoff = first
      ? await passRowOn(first, 'failed', declinedBy)
      : await enqueueNextDeclineHandoff({
        messageId,
        podId,
        declinedBy,
        ...(ownAgentFirstOn() ? { from: identityKey(options.agentName, options.instanceId) } : {}),
      });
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
  passFailedOn,
  passOnUnheard,
};
export {};

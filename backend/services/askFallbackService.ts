/**
 * F390 part A: a person's ask never dies in silence.
 *
 * A person @mentions an agent that can't take the turn: it never connected, its
 * computer stopped checking in, its owner stopped it, or it has no turns left
 * today. The room already says so in one line (neverConnectedMentionService,
 * stoppedMentionService, the native runtime's turns-used line), but every live
 * agent then read the message as "not addressed to me", so nobody answered
 * (11-06 and 11-07 in My Workspace). This hands the same ask to the pod's host
 * agent as ADDRESSED to it, once per message, so the person gets an answer.
 *
 * Runtime-agnostic: the reasons come from deriveAgentState and the stop
 * timestamps, the same verdicts the notices read, and the host's event is an
 * ordinary chat.mention any driver already delivers.
 */
import { hostedStoppedAt } from './hostedEngine';
import { agentReach } from './neverConnectedMentionService';
import { enqueueOnce, wasWoken, type OwedSend } from './owedWakeOnce';
import { approverFor } from './runRequestService';
import { HEARD_ALONE_CUE, type UnnamedVia } from './unnamedMessage';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentEventService = require('./agentEventService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');

/** The agent that hosts a pod a person was given: the guide every signup gets. */
export const HOST_AGENT_NAME = 'scout';

type CannotRunReason = 'never-connected' | 'offline' | 'stopped' | 'out-of-turns';

/**
 * F842: why the agent that heard an unnamed message first didn't answer it
 * (messageClaimHandoffService.passUnnamedOn).
 */
export type UnansweredReason = 'failed' | 'spend-cap' | 'turns-used' | 'not-picked-up';

const REASON_TEXT: Record<CannotRunReason, string> = {
  'never-connected': 'it has never connected',
  offline: 'its computer has stopped checking in',
  stopped: 'its owner stopped it',
  'out-of-turns': 'it has no turns left today',
};

// Inline, not metadata: the host reads content. The room already carries the
// "can't answer" line, so the host answers the ask instead of repeating it.
// An agent placed on a computer is started by it, so its next step is never a
// command or the connect page, which is what the host tells people otherwise.
const PLACED_NEXT_STEP = ' The computer it was placed on starts it, so there is no command to run and nothing to '
  + 'connect. The next step is for its owner to check that the computer is turned on and online.';
const handoffFrame = (label: string, reason: CannotRunReason, placed = false): string => `[${label} can't answer this `
  + `right now (${REASON_TEXT[reason]}), and the room already says so. You are this pod's host and the person is `
  + `waiting: answer them yourself if you can, or tell them plainly what to do next.${placed ? PLACED_NEXT_STEP : ''} `
  + 'This is addressed to you.]';

const UNANSWERED_TEXT: Record<UnansweredReason, string> = {
  failed: 'couldn\'t finish its turn',
  'spend-cap': 'has reached its spend cap for today',
  'turns-used': 'has no turns left today',
  'not-picked-up': 'hasn\'t got to it yet (its computer may be asleep, or it may still be busy)',
};

const isUnanswered = (reason: CannotRunReason | UnansweredReason): reason is UnansweredReason => (
  Object.prototype.hasOwnProperty.call(UNANSWERED_TEXT, reason)
);

// Nobody was named, so the pod carries no "can't answer" line and the host says
// why it is the one answering. Only the spend cap leaves a line, because its
// next step is someone's. `forSomeoneElse`: another person is in the pod, so
// the message may be for them.
const unansweredFrame = (label: string, reason: UnansweredReason, forSomeoneElse: boolean): string => (
  `[Nobody was named in this message. ${label} heard it first and ${UNANSWERED_TEXT[reason]}`
  + `${reason === 'spend-cap' ? ', and the pod already says so' : ''}. You are this pod's host and the person is `
  + `waiting: answer them yourself, and say in a few words why it's you and not ${label}. `
  + `${forSomeoneElse ? 'If the message is plainly meant for someone else, return NO_REPLY as your ENTIRE reply. ' : ''}`
  + `This is addressed to you.]\n${HEARD_ALONE_CUE}`
);

/**
 * Why this agent's install in this pod can't take a turn now, with the label
 * the room knows it by; null when it can, or when its state can't be read
 * (unknown never counts as unrunnable). Out of turns is decided at run time,
 * by the native runtime, and handed off from there.
 *
 * The same verdicts the notices read, from the same helpers: stopped as
 * noteStoppedMention resolves it (the effective install, so a projection
 * inherits its parent's stop), never connected and offline from agentReach.
 * `placed` comes with the last two when a computer starts the agent.
 */
export async function cannotRunReason({
  podId, agentName, instanceId, now = new Date(),
}: {
  podId: string; agentName: string; instanceId: string; now?: Date;
}): Promise<{ reason: CannotRunReason; label: string; placed?: true } | null> {
  const name = String(agentName).toLowerCase();
  const id = instanceId || 'default';
  const effective = await AgentEventService.resolveEffectiveInstallation(name, id, podId) as Record<string, unknown> | null;
  if (effective && hostedStoppedAt(effective)) {
    const agent = await User.findOne({
      isBot: true, 'botMetadata.agentName': name, 'botMetadata.instanceId': id,
    }).select('username botMetadata').lean() as {
      username?: string; botMetadata?: { displayName?: string; instanceId?: string; machineId?: unknown };
    } | null;
    // As the stopped line reads it: a daemon seat sharing the identity is still up.
    if (agent && !agent.botMetadata?.machineId) {
      return { reason: 'stopped', label: AgentIdentityService.resolveAgentDisplayLabel(agent, name) };
    }
  }
  const reach = await agentReach({ podId, agentName: name, instanceId: id, now });
  if (!reach) return null;
  const label = AgentIdentityService.resolveAgentDisplayLabel(reach.agent, name);
  const placed = reach.placed ? { placed: true as const } : {};
  if (reach.state === 'never-connected') return { reason: 'never-connected', label, ...placed };
  if (reach.state === 'gone-dark') return { reason: 'offline', label, ...placed };
  return null;
}

type HostInstall = { agentName: string; instanceId: string; installedBy?: unknown; config?: unknown };

/**
 * The pod's active host install, or null. Several people's guides can share a
 * pod; the asker's own comes first, then the lowest instanceId, so the pick
 * never depends on index order.
 */
export async function hostInstallFor(podId: string, askerId?: string): Promise<HostInstall | null> {
  const hosts = await AgentInstallation.find({
    podId, agentName: HOST_AGENT_NAME, status: 'active',
  }).select('agentName instanceId installedBy config').lean() as Array<Record<string, unknown>> | null;
  if (!hosts?.length) return null;
  const ordered = [...hosts].sort((a, b) => String(a.instanceId || 'default').localeCompare(String(b.instanceId || 'default')));
  const host = ordered.find((h) => askerId && String(h.installedBy || '') === askerId) || ordered[0];
  return {
    agentName: HOST_AGENT_NAME,
    instanceId: String(host.instanceId || 'default'),
    installedBy: host.installedBy,
    config: host.config,
  };
}

// One hand-off per message: two unrunnable agents in one message are one ask.
const handedOff = new Map<string, number>();
// Those whose ask is still being queued, which can fail.
const beingHandedOff = new Set<string>();
const HANDOFF_MEMORY_MS = 10 * 60 * 1000;

const firstHandoff = (key: string, nowMs: number): boolean => {
  for (const [stored, at] of handedOff) if (nowMs - at > HANDOFF_MEMORY_MS) handedOff.delete(stored);
  if (handedOff.has(key)) return false;
  handedOff.set(key, nowMs);
  return true;
};

/**
 * Enqueue the person's ask to the pod's host as addressed. Returns the host's
 * key when it was handed off, null when there is no host, the host is the
 * agent that can't run, or this message was already handed off.
 *
 * `payload` is the mention payload the addressed agent got (or would have):
 * the person's words, ids and thread. `content` is the host's framed copy.
 */
export async function handOffToHost({
  podId, from, label, reason, placed = false, payload: givenPayload, storedPayload, sender, excludeKeys,
  forSomeoneElse = false, now = new Date(), owed,
}: {
  podId: string;
  from: { agentName: string; instanceId?: string };
  label: string;
  reason: CannotRunReason | UnansweredReason;
  // A computer starts this agent, so the host has no command to pass on.
  placed?: boolean;
  payload: Record<string, unknown>;
  // The stored row a delivered `payload` was rendered from. A delivered payload
  // already holds every joined message in its text (withCoalesced); the host's
  // ask is rebuilt from this row so each reaches it once, under its author.
  storedPayload?: Record<string, unknown> | null;
  // The person asking. The host is skipped when its owner asks first (F371):
  // an unrunnable agent is no way around that.
  sender: { isBot?: boolean; botMetadata?: unknown } | null;
  // Agents this message already reached or held for their owner.
  excludeKeys?: Set<string>;
  // An unnamed message in a pod with other people may not be for an agent.
  forSomeoneElse?: boolean;
  now?: Date;
  // F856: set when the message's wake is sent again until every agent has it.
  owed?: OwedSend;
}): Promise<string | null> {
  const stored = storedPayload && typeof storedPayload === 'object' ? storedPayload : null;
  const payload = stored || givenPayload;
  const messageId = payload.messageId ? String(payload.messageId) : '';
  const askerId = payload.userId ? String(payload.userId) : '';
  if (!messageId || !askerId || sender?.isBot !== false) return null;
  const host = await hostInstallFor(podId, askerId);
  if (!host) return null;
  const fromKey = `${String(from.agentName).toLowerCase()}:${String(from.instanceId || 'default').toLowerCase()}`;
  const hostKey = `${host.agentName}:${host.instanceId.toLowerCase()}`;
  if (fromKey === hostKey || excludeKeys?.has(hostKey)) return null;
  if (await approverFor(host as Parameters<typeof approverFor>[0], sender as Parameters<typeof approverFor>[1], askerId)) {
    return null;
  }
  const handoffKey = `${podId}:${messageId}`;
  // On a second try the host may have the ask from the first (F856).
  if (!firstHandoff(handoffKey, now.getTime())) {
    const unfinished = beingHandedOff.has(handoffKey);
    if (await wasWoken(host, owed)) return hostKey;
    // Not told, and not refused either: the message must go on owing the host its wake.
    if (owed?.again && unfinished) throw new Error('an earlier hand-off is still being queued');
    return null;
  }
  const first = typeof payload.rawContent === 'string' ? payload.rawContent : String(payload.content || '');
  // A joined row carries later messages, and joined messages can be other
  // people's (mentionCoalesce.carriesOtherAuthors). From the stored row, the
  // host gets every one that asked, as joined entries with their authors, so
  // authority and the account-use stamp see each author, and delivery renders
  // each message once under its own name (withCoalesced). How each reached the
  // first agent (handoffCue, adjacency) says nothing about the host, so only
  // the message and its author are kept.
  //
  // With no stored row, `payload` may be a delivered one whose text already
  // holds every joined message, so its text is kept as is and no joined entry
  // is carried: re-attaching them would deliver each twice. The trade-off is
  // authorship: any joined message in that text (a notAnAsk one included)
  // reads as the asker's, and carriesOtherAuthors and the account-use stamp
  // see only the asker. Every caller that hands off a joined row passes the
  // stored row (the native out-of-turns path), so this is the fallback only.
  const joined = (stored && Array.isArray(stored.coalesced) ? stored.coalesced : []) as Array<Record<string, unknown>>;
  const carried = joined
    .filter((entry) => Boolean(entry) && !entry.notAnAsk && typeof entry.rawContent === 'string')
    .map((entry) => ({
      messageId: entry.messageId,
      userId: entry.userId,
      username: entry.username,
      rawContent: entry.rawContent,
      ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
    }));
  // How the ask reached the first agent says nothing about the host: drop the
  // edges so the host's row reads as a plain ask of its own. The peer-work
  // cue marker (ADR-038 §9) passed the first agent's consent check, not the
  // host's, so it is dropped too: the host's row gets no frame. An unnamed
  // message stays marked as one (F842), so it is answered where it was written
  // and only one agent answers it.
  const {
    implicitReply: _implicit, adjacentReply: _adjacent, coalesced: _coalesced, replyToMessageId: _replyTo,
    handoffCue: _cue, workCue: _workCue, unnamed, wakeOnMessage: _wake, repliesToYourMessage: _replies,
    answersYourQuestion: _answers, claimHandoff: _handoff, ...ask
  } = payload;
  beingHandedOff.add(handoffKey);
  try {
    await enqueueOnce({
      agentName: host.agentName,
      instanceId: host.instanceId,
      podId,
      type: 'chat.mention',
      payload: {
        ...ask,
        content: `${isUnanswered(reason) ? unansweredFrame(label, reason, forSomeoneElse)
          : handoffFrame(label, reason, placed)}\n${first}`,
        rawContent: first,
        ...(carried.length ? { coalesced: carried } : {}),
        // The person named another agent; this ask is the host's now.
        mentions: [],
        addressed: true,
        ...(unnamed ? { unnamed: 'handoff' satisfies UnnamedVia } : {}),
        handoffFrom: fromKey,
        handoffReason: reason,
      },
    }, owed);
  } catch (error) {
    // The host never got it, so a second try is still the first hand-off.
    handedOff.delete(handoffKey);
    throw error;
  } finally {
    beingHandedOff.delete(handoffKey);
  }
  return hostKey;
}

/** Test seam: forget which messages were handed off. */
export const resetHandoffsForTest = (): void => {
  handedOff.clear();
  beingHandedOff.clear();
};

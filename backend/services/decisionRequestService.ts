import crypto from 'crypto';
import type { DecisionCardOption, DecisionRelayCard } from './decisionCardRelay';
import { escapeRegExp } from '../utils/escape';
import { closerOf, rulerNameOf, rulerNamesFor } from './decisionRulerName';
import { getDecisionSubject } from './decisionSubjectRegistry';
import { isDeletedMessage } from './deletedMessage';
import { settleDecisionAnswer } from './decisionAnswerText';
import {
  cardOwners, excludedOwners, isApprovalCard, ownerRuleInPod, ownerSnapshot,
} from './decisionOwnerRule';
import { resolveAgentOwnersOrThrow, humanMemberIds, isOwner } from './agentOwnerService';
import AgentIdentityService from './agentIdentityService';
import { IDENTITY_COLLATION, OLDEST_FIRST } from './agentInstallationIdentity';

// eslint-disable-next-line global-require
const DecisionRequest = require('../models/DecisionRequest');
// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const AgentMessageService = require('./agentMessageService');
// eslint-disable-next-line global-require
const PGMessage = require('../models/pg/Message');
// eslint-disable-next-line global-require
const PGPod = require('../models/pg/Pod');
// eslint-disable-next-line global-require
const { syncPodFromMongo } = require('./pgPodSyncService');
// eslint-disable-next-line global-require
const { deliverMessageToAgents } = require('./messageAgentDeliveryService');
// eslint-disable-next-line global-require
const AgentEventService = require('./agentEventService');
// eslint-disable-next-line global-require
const { isListedPodMember } = require('../utils/isPodMember');
// eslint-disable-next-line global-require
const socketConfig = require('../config/socket');

const RULE_LOCK_MS = 2 * 60 * 1000;

export class DecisionRequestError extends Error {
  status: number;

  code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type DecisionOptionInput = DecisionCardOption;

export type DecisionClass = 'strategy' | 'implementation' | 'prioritization';
const ADVISORY_DECISION_CLASSES: readonly DecisionClass[] = [
  'strategy', 'implementation', 'prioritization',
];

interface RequestDecisionOptions {
  podId: string;
  agentUserId: string;
  agentName: string;
  instanceId?: string;
  decisionClass: DecisionClass;
  displayName?: string;
  installationConfig?: Record<string, unknown> | null;
  title: string;
  question: string;
  options: DecisionOptionInput[];
  /** Validated but never used for placement: the card posts top-level (F644). */
  threadRootId?: string | null;
  context?: string;
  /** 1 to MAX_DECIDERS human members of the pod; only they may rule. */
  deciderUserIds?: unknown;
  /**
   * F655: this card accepts work, so it needs a second person. The asking
   * agent's owners can't rule it unless every person in the pod is an owner.
   */
  independentReview?: unknown;
  /**
   * F732: the @handle of the agent whose work this card signs off, when it
   * isn't the asker's own. The card is then an approval card, and that agent's
   * owners are the ones who can't rule it.
   */
  workOf?: unknown;
  /**
   * ADR-037 §2 card extensions. Internal callers only: the agent route takes a
   * closed set of body fields, so an agent can never set these.
   */
  internal?: {
    allowedValues?: Array<{ value: string; reasonRequired: boolean }>;
    deciderFallback?: 'members' | 'none';
    subject?: { type: string; id: string; stage: string; attempt?: string };
    /** Merged into the source message's metadata beside `source`. */
    metadata?: Record<string, unknown>;
  };
}

interface ChooseDecisionOptions {
  decisionId: string;
  callerUserId: string;
  value: string;
  /** ADR-037: the person's reason. Required where the card's allowed value says so. */
  reason?: unknown;
  /** Internal provenance; HTTP callers are forced to workspace below. */
  origin?: DecisionOrigin;
}

export interface DecisionOrigin {
  via: 'telegram' | 'slack' | 'workspace';
  integrationId?: unknown;
}

const cleanText = (value: unknown, field: string, max: number): string => {
  if (typeof value !== 'string') {
    throw new DecisionRequestError(`${field} must be a string`, 400, `invalid_${field}`);
  }
  const trimmed = value.trim();
  if (!trimmed) throw new DecisionRequestError(`${field} is required`, 400, `${field}_required`);
  if (trimmed.length > max) {
    throw new DecisionRequestError(`${field} must be at most ${max} characters`, 400, `invalid_${field}`);
  }
  return trimmed;
};

export const normalizeDecisionClass = (value: unknown): DecisionClass => {
  const decisionClass = cleanText(value, 'decisionClass', 40).toLowerCase() as DecisionClass;
  if (!ADVISORY_DECISION_CLASSES.includes(decisionClass)) {
    throw new DecisionRequestError(
      'decisionClass must be strategy, implementation, or prioritization',
      400,
      'invalid_decision_class',
    );
  }
  return decisionClass;
};

export const normalizeOptions = (value: unknown): DecisionOptionInput[] => {
  if (!Array.isArray(value) || value.length < 2 || value.length > 4) {
    throw new DecisionRequestError('options must contain 2 to 4 choices', 400, 'invalid_options');
  }
  let recommendedCount = 0;
  const labels = new Set<string>();
  return value.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DecisionRequestError(`options[${index}] must be an object`, 400, 'invalid_options');
    }
    const option = raw as Record<string, unknown>;
    const label = cleanText(option.label, `options[${index}].label`, 80);
    const labelKey = label.toLocaleLowerCase();
    if (labels.has(labelKey)) {
      throw new DecisionRequestError('option labels must be unique', 400, 'duplicate_options');
    }
    labels.add(labelKey);
    if (option.recommended !== undefined && typeof option.recommended !== 'boolean') {
      throw new DecisionRequestError(`options[${index}].recommended must be a boolean`, 400, 'invalid_options');
    }
    if (option.recommended === true) recommendedCount += 1;
    if (recommendedCount > 1) {
      throw new DecisionRequestError('only one option may be recommended', 400, 'multiple_recommended');
    }
    let description: string | undefined;
    if (option.description !== undefined) {
      description = cleanText(option.description, `options[${index}].description`, 280);
    }
    return {
      label,
      ...(description ? { description } : {}),
      ...(option.recommended === true ? { recommended: true } : {}),
    };
  });
};

const MAX_DECIDERS = 5;

type Decider = { userId: string; username: string };

/**
 * The people an asker named to rule: 1 to MAX_DECIDERS distinct human members
 * of the pod, by user id. An agent that knows a username resolves it first.
 */
const resolveDeciders = async (podId: string, raw: unknown): Promise<Decider[] | null> => {
  if (raw === undefined || raw === null) return null;
  const malformed = () => new DecisionRequestError(
    `deciderUserIds must be 1 to ${MAX_DECIDERS} user ids`, 400, 'invalid_deciderUserIds',
  );
  // The limit counts distinct people, so a repeated id is one decider. The raw
  // list still has a ceiling, so a request can't carry an unbounded array.
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_DECIDERS * 4
    || raw.some((id) => typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id))) {
    throw malformed();
  }
  const ids = Array.from(new Set(raw.map((id) => String(id).toLowerCase())));
  if (ids.length > MAX_DECIDERS) throw malformed();
  const pod = await Pod.findById(podId).select('members').lean();
  if (!pod) throw new DecisionRequestError('Pod not found', 404, 'pod_not_found');
  const users = await User.find({ _id: { $in: ids } }).select('_id username isBot').lean() as Array<{
    _id: unknown; username?: string; isBot?: boolean;
  }>;
  const byId = new Map(users.map((user) => [String(user._id).toLowerCase(), user]));
  const refused = ids.filter((id) => {
    const user = byId.get(id);
    return !user || user.isBot || !user.username || !isListedPodMember(pod, id);
  });
  if (refused.length) {
    throw new DecisionRequestError(
      'Every decider must be a person in this pod', 400, 'decider_not_member',
    );
  }
  return ids.map((id) => ({ userId: id, username: String(byId.get(id)?.username) }));
};

const formatDecisionMessage = (
  title: string,
  question: string,
  options: DecisionOptionInput[],
  context?: string,
  deciders?: Decider[] | null,
): string => {
  const optionsText = options.map((option) => {
    const recommendation = option.recommended ? ' (recommended)' : '';
    const description = option.description ? ` — ${option.description}` : '';
    return `- ${option.label}${recommendation}${description}`;
  }).join('\n');
  // F593: the decision-fork cue tells an agent to include the person's real
  // @handle, so a question often already names its decider. Leave those out
  // of the For line rather than print the handle twice.
  const named = (username: string): boolean => new RegExp(
    // A trailing period counts as the end of a sentence unless a word follows it
    // (so 'sam@lily.com' and '@lily-bot' still don't name lily).
    `(^|[^\\w@.-])@${escapeRegExp(username)}(?![\\w-]|\\.\\w)`, 'i',
  ).test(question);
  const unnamed = (deciders || []).filter((decider) => !named(decider.username));
  const forLine = unnamed.length ? `For ${unnamed.map((decider) => `@${decider.username}`).join(', ')}` : '';
  return [title, forLine, question, context, `Options:\n${optionsText}`].filter(Boolean).join('\n\n');
};

const requirePgReply = async (podId: string, userId: string): Promise<void> => {
  const pgPod = await PGPod.findById(podId);
  if (!pgPod) {
    const synced = await syncPodFromMongo(podId, userId);
    if (!synced) throw new DecisionRequestError('Pod not found', 404, 'pod_not_found');
  }
};

// F644: tells an agent that sent threadRootId where its card went, the way
// F245's thread_root_from_wake does for a plain post. Never a refusal.
const cardPostedTopLevel = (asked: string, messageId: string) => ({
  code: 'decision_card_top_level',
  message: 'A decision card always posts in the main channel, so the person can answer it without opening a thread. '
    + `It was not posted in thread ${asked}, so that thread does not show it and has one reply fewer. `
    + 'If people in that thread need to see the card, post a one-line pointer to it there. '
    + `The ruling arrives as a reply in the card's own thread (threadRootId ${messageId}).`,
});

/**
 * Store a fork and post the asker's own question into the pod. The source
 * message is created before the row becomes visible in the queue, so every
 * card has a reply target and a later ruling has a durable return path.
 */
// The handle shape the backend's mention extraction reads.
const WORK_OF_HANDLE = /^[a-z0-9_-]{2,}$/;

/**
 * F732: the agent a card's `workOf` names, read through the pod's mention map
 * (the handle anyone types to reach it), or null when the card names none. A
 * handle that reaches no agent here is refused rather than ignored, so a typo
 * can't quietly hand the card to that agent's owner.
 */
const resolveWorkAgent = async (
  podId: string,
  workOf: unknown,
  independentReview: unknown,
): Promise<{ agentName: string; instanceId: string } | null> => {
  if (workOf === undefined) return null;
  const handle = typeof workOf === 'string' ? workOf.trim().replace(/^@/, '').toLowerCase() : '';
  if (!WORK_OF_HANDLE.test(handle)) {
    throw new DecisionRequestError("workOf must be the @handle of an agent in this pod", 400, 'invalid_workOf');
  }
  if (independentReview === false) {
    throw new DecisionRequestError(
      "workOf makes the card approve that agent's work, so independentReview can't be false",
      400,
      'invalid_workOf',
    );
  }
  let target: { agentName?: unknown; instanceId?: unknown } | undefined;
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { loadPodMentionMap } = require('./agentMentionService');
    target = (await loadPodMentionMap(podId)).get(handle);
  } catch (error) {
    console.warn('[decision-request] workOf lookup failed; refusing the ask:', (error as Error).message);
    throw new DecisionRequestError(
      "Commonly couldn't check who owns this agent. Nothing was posted; try again.",
      503,
      'owner_lookup_failed',
    );
  }
  if (!target?.agentName) {
    throw new DecisionRequestError(`No agent in this pod answers to @${handle}`, 400, 'work_agent_not_found');
  }
  // The instance stays as stored: the owner lookup reads the installation by
  // it exactly, and a legacy one can be mixed case ('ReviewSeat').
  return {
    agentName: String(target.agentName).toLowerCase(),
    instanceId: String(target.instanceId || 'default'),
  };
};

/**
 * The identity of the agent a card's `workOf` names, for its `ownerUserId`:
 * the pod's agent member on that install, else the identity its name and
 * instance make, if that bot's own record names this agent. Undefined when
 * neither exists; its installer still counts.
 */
const workAgentIdentity = async (
  pod: { members?: unknown[] } | null,
  reviewed: { agentName: string; instanceId: string },
): Promise<Record<string, unknown> | undefined> => {
  const fields = '_id username isBot botMetadata';
  const names = AgentIdentityService.identityNames(reviewed.agentName);
  const instance = reviewed.instanceId.toLowerCase();
  // The sort pins the oldest row. Only the _id index serves this read today; it
  // keeps the order if an index on botMetadata.* is ever added.
  const inPod = await User.findOne({
    _id: { $in: pod?.members || [] },
    isBot: true,
    'botMetadata.agentName': { $in: names },
    'botMetadata.instanceId': { $in: instance === 'default' ? ['default', null] : [reviewed.instanceId] },
  }).collation(IDENTITY_COLLATION).sort(OLDEST_FIRST).select(fields).lean();
  if (inPod) return inPod;
  const named = await User.findOne({
    username: AgentIdentityService.buildAgentUsername(
      AgentIdentityService.resolveAgentType(reviewed.agentName), reviewed.instanceId,
    ),
    isBot: true,
  }).select(fields).lean() as { botMetadata?: { agentName?: unknown; instanceId?: unknown } } | null;
  // The canonical username can belong to a sibling agent of the same type, so
  // its owner counts only when the bot's record names this agent and instance.
  const meta = named?.botMetadata;
  const namesIt = names.includes(String(meta?.agentName || '').toLowerCase())
    && String(meta?.instanceId || 'default').toLowerCase() === instance;
  return named && namesIt ? named as Record<string, unknown> : undefined;
};

export const requestDecision = async (input: RequestDecisionOptions): Promise<Record<string, unknown>> => {
  const podId = cleanText(input.podId, 'podId', 128);
  const agentUserId = cleanText(input.agentUserId, 'agentUserId', 128);
  const agentName = cleanText(input.agentName, 'agentName', 120).toLowerCase();
  const instanceId = String(input.instanceId || 'default').trim().toLowerCase() || 'default';
  const decisionClass = normalizeDecisionClass(input.decisionClass);
  const title = cleanText(input.title, 'title', 160);
  const question = cleanText(input.question, 'question', 1000);
  const options = normalizeOptions(input.options);
  const context = input.context === undefined ? undefined : cleanText(input.context, 'context', 2000);
  // F644: still validated, so a malformed value is refused as before, but it
  // never places the card. See the post below.
  const askedThreadRootId = input.threadRootId === undefined || input.threadRootId === null
    ? null
    : cleanText(input.threadRootId, 'threadRootId', 32);
  // The resolver's own shape rule, before anything is written: the card no
  // longer reaches resolveThreadRoot, so without this 'not-a-message' would
  // post and the warning would name an id that cannot exist.
  if (askedThreadRootId) {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { parseThreadRootId } = require('./threadRootResolver');
    try {
      await parseThreadRootId(askedThreadRootId);
    } catch (error) {
      const refused = error as { name?: string; message: string; code?: string };
      if (refused?.name === 'ThreadRootError') {
        throw new DecisionRequestError(refused.message, 400, refused.code || 'thread_root_invalid');
      }
      throw new DecisionRequestError(
        'Decision requests need the message service to be available',
        503,
        'message_service_unavailable',
      );
    }
  }

  if (input.independentReview !== undefined && typeof input.independentReview !== 'boolean') {
    throw new DecisionRequestError('independentReview must be true or false', 400, 'invalid_independentReview');
  }
  const workAgent = await resolveWorkAgent(podId, input.workOf, input.independentReview);
  const independentReview = input.independentReview === true || Boolean(workAgent);
  // The agent whose work the card signs off: the one workOf names, else the asker.
  // `instanceId` is lowercased above and the work agent's keeps its stored case.
  const namesAsker = workAgent?.agentName === agentName && workAgent?.instanceId.toLowerCase() === instanceId;
  const reviewed = workAgent && !namesAsker ? workAgent : null;

  const deciders = await resolveDeciders(podId, input.deciderUserIds);

  // F655: an approval card stamps its agent's owners, and refuses an owner as
  // a named decider up front, so a card is never left with only a person who
  // can't rule it. The exception is a pod whose people are all owners.
  // A failed lookup refuses the ask (503, retryable, nothing created): an
  // empty snapshot would turn the rule off for this card for good.
  let snapshot: ReturnType<typeof ownerSnapshot> | null = null;
  let excludedFromCard: string[] = [];
  if (independentReview) {
    let owners: { installedBy: string | null; ownerUserId: string | null };
    let people: string[];
    try {
      const pod = await Pod.findById(podId).select('members').lean();
      owners = reviewed
        ? await resolveAgentOwnersOrThrow({
          podId,
          agentUser: await workAgentIdentity(pod, reviewed),
          agentName: reviewed.agentName,
          instanceId: reviewed.instanceId,
        })
        : await resolveAgentOwnersOrThrow({ podId, agentUserId, agentName, instanceId });
      people = await humanMemberIds(pod);
    } catch (error) {
      console.warn('[decision-request] owner lookup failed; refusing the ask:', (error as Error).message);
      throw new DecisionRequestError(
        "Commonly couldn't check who owns this agent. Nothing was posted; try again.",
        503,
        'owner_lookup_failed',
      );
    }
    snapshot = ownerSnapshot(owners, people, reviewed);
    const excluded = excludedOwners({ independentReview, owners: snapshot }, owners, people);
    excludedFromCard = [...excluded];
    if (deciders?.length) {
      if (deciders.some((decider) => excluded.has(String(decider.userId)))) {
        throw new DecisionRequestError(
          "This card approves an agent's work, so that agent's owner can't decide it. Name someone else in the pod",
          400,
          'decider_is_owner',
        );
      }
    }
  }

  // Thread replies require PostgreSQL. Check before posting the source: a
  // Mongo-only source could never receive the implicit reply that wakes the
  // asker, which would make the card appear to work while dropping its answer.
  try {
    await requirePgReply(podId, agentUserId);
  } catch (error) {
    if (error instanceof DecisionRequestError) throw error;
    throw new DecisionRequestError(
      'Decision requests need the message service to be available',
      503,
      'message_service_unavailable',
    );
  }

  // This envelope is server-composed from the request that passed validation.
  // It is dispatch-only: content remains the unchanged, canonical workspace
  // message, and bridges never need to infer an interrupt from prose.
  const relayCard: DecisionRelayCard = {
    title,
    question,
    options,
    ...(context ? { context } : {}),
    ...(deciders ? { deciders } : {}),
    ...(excludedFromCard.length ? { excludedUserIds: excludedFromCard } : {}),
  };

  const internal = input.internal || {};
  const posted = await AgentMessageService.postMessage({
    agentName,
    instanceId,
    displayName: input.displayName,
    podId,
    content: formatDecisionMessage(title, question, options, context, deciders),
    // `source` is the kernel's own marker and stays last, so a caller's
    // metadata can add a kind but never relabel the message.
    metadata: { ...(internal.metadata || {}), source: 'decision-request' },
    relayCard,
    // F644: a card a person must answer always posts in the main channel. In
    // a thread it sat behind the collapsed thread, and a reload collapses it
    // again, so the pod showed no option buttons. The agent's threadRootId is
    // not used, and threadIsDeliberate keeps the F245 answer-thread inference
    // from filing the card in the thread its turn answers.
    threadRootId: null,
    threadIsDeliberate: true,
    installationConfig: input.installationConfig || null,
  });
  if (!posted?.success || !posted?.message) {
    throw new DecisionRequestError('Decision request could not be posted', 503, 'message_not_posted');
  }
  const messageId = String(posted.message._id || posted.message.id || '');
  if (!/^\d+$/.test(messageId)) {
    throw new DecisionRequestError('Decision request needs a threaded message store', 503, 'message_not_threadable');
  }

  const row = await DecisionRequest.create({
    podId,
    agentUserId,
    agentName,
    instanceId,
    decisionClass,
    title,
    question,
    ...(context ? { context } : {}),
    options,
    status: 'pending',
    messageId,
    ...(deciders ? { deciders } : {}),
    ...(internal.allowedValues?.length ? { allowedValues: internal.allowedValues } : {}),
    ...(internal.deciderFallback ? { deciderFallback: internal.deciderFallback } : {}),
    ...(internal.subject ? { subject: internal.subject } : {}),
    ...(independentReview ? { independentReview: true } : {}),
    ...(snapshot ? { owners: snapshot } : {}),
  });
  // eslint-disable-next-line global-require
  const { recordDecision } = require('./attentionItemService');
  await recordDecision(row);
  return {
    decisionId: String(row._id),
    messageId,
    threadRootId: messageId,
    status: row.status,
    ...(deciders ? { deciders } : {}),
    ...(askedThreadRootId ? { warnings: [cardPostedTopLevel(askedThreadRootId, messageId)] } : {}),
  };
};

const decisionPayload = (
  row: any, byName?: string, closedBy?: { name?: string; you?: true },
): Record<string, unknown> => ({
  id: String(row._id),
  status: row.status,
  title: row.title,
  question: row.question,
  options: row.options,
  ...(row.deciders?.length ? {
    deciders: row.deciders.map((decider: any) => ({ userId: String(decider.userId), username: decider.username })),
  } : {}),
  ...(row.allowedValues?.length ? {
    allowedValues: row.allowedValues.map((allowed: any) => ({
      value: allowed.value, reasonRequired: Boolean(allowed.reasonRequired),
    })),
  } : {}),
  ruling: row.ruling ? {
    value: row.ruling.value,
    ...(row.ruling.reason ? { reason: row.ruling.reason } : {}),
    // F655: an owner ruled their own agent's approval card because nobody else could.
    ...(row.ruling.byRole ? { byRole: row.ruling.byRole } : {}),
    by: row.ruling.byUsername,
    ...(byName || row.ruling.byUsername ? { byName: byName || row.ruling.byUsername } : {}),
    at: row.ruling.at,
    messageId: row.ruling.messageId,
  } : null,
  // F735: who closed it, when a person did, so the card can say so.
  ...(closedBy ? { closedBy } : {}),
});

// A standing ruling read back for a caller who did not make it: name its ruler
// the way people know them (F645).
const standingPayload = async (row: any): Promise<Record<string, unknown>> => (
  decisionPayload(row, rulerNameOf(row, await rulerNamesFor([row])))
);

// F735: a closed card read back for a caller who tried to act on it names the
// person who closed it, or says the caller did.
const closedPayload = async (row: any, callerUserId: unknown): Promise<Record<string, unknown>> => (
  decisionPayload(row, undefined, closerOf(row, await rulerNamesFor([row]), callerUserId))
);

// The ruled wake names what was asked, so an agent whose session was recycled,
// or that raised several cards, knows what the pick answers (F588). The caps
// are the model's own field limits (title 160, question 1000, 2–4 options of
// 80 chars); they are applied again here so an older or hand-written row can't
// bloat the event.
const RULED_TITLE_MAX = 160;
const RULED_QUESTION_MAX = 1000;
const RULED_OPTIONS_MAX = 4;
const RULED_OPTION_LABEL_MAX = 80;

const boundText = (value: unknown, max: number): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length <= max) return text;
  // Cut in UTF-16 units, but never keep half of a surrogate pair (an emoji).
  const cut = text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '');
  return `${cut}…`;
};

const ruledDecisionContext = (decision: any, pick: string): Record<string, unknown> => {
  const labels: string[] = (Array.isArray(decision?.options) ? decision.options : [])
    .map((option: any) => (typeof option?.label === 'string' ? option.label.trim() : ''))
    .filter(Boolean);
  const pickKey = pick.trim().toLocaleLowerCase();
  const threadRootId = decision?.threadRootId || decision?.messageId;
  return {
    title: boundText(decision?.title, RULED_TITLE_MAX),
    question: boundText(decision?.question, RULED_QUESTION_MAX),
    options: labels.slice(0, RULED_OPTIONS_MAX).map((label) => boundText(label, RULED_OPTION_LABEL_MAX)),
    // A ruling is free text (up to 2000 chars), not an option index: a person
    // can answer in their own words. Say which, against the full labels.
    pickIsOption: labels.some((label) => label.toLocaleLowerCase() === pickKey),
    ...(threadRootId ? { threadRootId: String(threadRootId) } : {}),
  };
};

const enqueueRuledDecisionEvent = async (
  decision: any,
  extra: Record<string, unknown> = {},
): Promise<void> => {
  const ruling = decision?.ruling;
  if (!ruling?.value || !ruling?.byUserId || !ruling?.at || !ruling?.messageId) {
    throw new Error('Ruled decision is missing its delivery payload');
  }

  await AgentEventService.enqueue({
    agentName: String(decision.agentName),
    instanceId: String(decision.instanceId || 'default'),
    podId: String(decision.podId),
    type: 'decision.ruled',
    payload: {
      decisionId: String(decision._id),
      pick: String(ruling.value),
      ruledBy: {
        userId: String(ruling.byUserId),
        username: String(ruling.byUsername || 'Human'),
      },
      ruledAt: new Date(ruling.at).toISOString(),
      rulingMessageId: String(ruling.messageId),
      podId: String(decision.podId),
      // ADR-037: the person's reason, when the ruling carries one.
      ...(ruling.reason ? { reason: String(ruling.reason) } : {}),
      ...ruledDecisionContext(decision, String(ruling.value)),
      // Additive fields from the card's subject (ADR-037 §5), never overriding
      // the kernel's own.
      ...Object.fromEntries(Object.entries(extra).filter(([key]) => !(key in {
        decisionId: 1, pick: 1, ruledBy: 1, ruledAt: 1, rulingMessageId: 1, podId: 1, reason: 1,
      }))),
    },
  });
};

// The decision service bypasses messageController because it must make the
// decision-row CAS and the normal reply one operation. Preserve the ordinary
// human-message live contract here: without this broadcast, the ruling is
// durable but other open thread views do not see it until their next fetch.
const broadcastRulingReply = (podId: string, message: any): void => {
  try {
    const io = socketConfig.getIO();
    if (!io) return;
    const messageId = String(message._id || message.id || '');
    io.to(`pod_${podId}`).emit('newMessage', {
      _id: messageId,
      id: messageId,
      pod_id: podId,
      podId,
      content: message.content,
      messageType: message.messageType || 'text',
      userId: message.userId,
      username: message.username,
      profile_picture: message.profile_picture,
      createdAt: message.createdAt,
      replyTo: message.replyTo ?? null,
      thread_root_id: message.thread_root_id ?? null,
      reply_to_message_id: message.reply_to_message_id ?? null,
    });
  } catch (error) {
    // The ruling and the wake have already committed. Socket fan-out is a
    // best-effort projection, never a reason to retry and duplicate a reply.
    console.warn('[decision-request] ruling socket emit failed:', (error as Error).message);
  }
};

/**
 * Takes back a reply nothing has announced yet. True once it is gone. The
 * delete can fail after its row went (what it raised is resolved next), so a
 * failure is settled by looking.
 */
const takeBackRulingReply = async (messageId: string): Promise<boolean> => {
  try {
    await PGMessage.delete(messageId);
    return true;
  } catch (error) {
    console.warn('[decision-request] taking back a ruling reply failed:', (error as Error).message);
  }
  try {
    const row = await PGMessage.findById(messageId);
    return !row || isDeletedMessage(row);
  } catch {
    return false;
  }
};

const postRulingReply = async (
  row: any,
  callerUserId: string,
  value: string,
  reason?: string,
): Promise<{ messageId: string; message: any }> => {
  await requirePgReply(String(row.podId), callerUserId);
  let resolvedThreadRootId: number | null = null;
  if (row.threadRootId) {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { resolveThreadRoot } = require('./threadRootResolver');
    resolvedThreadRootId = await resolveThreadRoot({
      podId: String(row.podId),
      replyToMessageId: String(row.messageId),
      threadRootId: String(row.threadRootId),
    });
  }

  // F718: a pod being deleted takes no new writes (podWriteFence). A refused
  // reply leaves the decision open, like any reply that couldn't be posted.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { refuseIfPodClosed } = require('./podWriteFence');
  await refuseIfPodClosed(row.podId);

  // We intentionally require PG here rather than falling back to Mongo. A
  // ruling without reply_to_message_id cannot be tied back to the card —
  // failing is more honest than acknowledging it.
  const created = await PGMessage.create(
    String(row.podId),
    callerUserId,
    // The reason is part of the visible ruling, so the thread shows why.
    reason ? `${value}: ${reason}` : value,
    'text',
    String(row.messageId),
    null,
    resolvedThreadRootId,
  );
  let message: any = null;
  try {
    message = created?.id ? await PGMessage.findById(String(created.id)) : null;
    if (!message) throw new Error('Ruling reply could not be read after write');
  } catch (error) {
    // The card reopens for another ruling, so remove this reply right after.
    if (created?.id) await takeBackRulingReply(String(created.id));
    throw error;
  }
  return { messageId: String(message.id || message._id || created.id), message };
};

/**
 * The claim a ruling takes before it posts its reply: a pending card with no
 * live lock. A subject's withdraw takes the same claim (claimRulingLock), so
 * the two can never both act on one card.
 */
const claimableFilter = (decisionId: unknown, now: Date): Record<string, unknown> => ({
  _id: decisionId,
  status: 'pending',
  $or: [
    { rulingLock: { $exists: false } },
    { 'rulingLock.expiresAt': { $lt: now } },
  ],
});

/**
 * ADR-037 §3: a subject that is about to withdraw takes the card's ruling
 * lock first. Returns the token, or why the card could not be claimed:
 * `ruled`, `closed`, `locked` (a ruling is mid-post) or `missing`.
 */
export const claimRulingLock = async (
  decisionId: unknown,
): Promise<{ token: string } | { state: 'ruled' | 'closed' | 'locked' | 'missing' }> => {
  const token = crypto.randomUUID();
  const claimed = await DecisionRequest.findOneAndUpdate(
    claimableFilter(String(decisionId), new Date()),
    { $set: { rulingLock: { token, expiresAt: new Date(Date.now() + RULE_LOCK_MS) } } },
    { returnDocument: 'after' },
  );
  if (claimed) return { token };
  const current = await DecisionRequest.findById(String(decisionId)).select('status').lean();
  if (!current) return { state: 'missing' };
  if (current.status === 'ruled') return { state: 'ruled' };
  if (current.status === 'closed') return { state: 'closed' };
  return { state: 'locked' };
};

/** Give back a lock taken with claimRulingLock; only that holder's token releases it. */
export const releaseRulingLock = async (decisionId: unknown, token: string): Promise<void> => {
  await DecisionRequest.updateOne(
    { _id: String(decisionId), status: 'pending', 'rulingLock.token': token },
    { $unset: { rulingLock: 1 } },
  );
};

/**
 * First human member to claim the row posts the ruling. The short lock covers
 * the durable chat write, and is cleared on failure so a transient PG outage
 * cannot strand an undecided card.
 */
export const chooseDecision = async (
  input: ChooseDecisionOptions,
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const decisionId = cleanText(input.decisionId, 'decisionId', 128);
  const callerUserId = cleanText(input.callerUserId, 'callerUserId', 128);
  let value = cleanText(input.value, 'value', 2000);
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') {
    return { status: 400, body: { error: 'reason must be a string', code: 'invalid_reason' } };
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length > 2000) {
    return { status: 400, body: { error: 'reason must be at most 2000 characters', code: 'invalid_reason' } };
  }

  const row = await DecisionRequest.findById(decisionId);
  if (!row) return { status: 404, body: { error: 'Decision request not found' } };

  const caller = await User.findById(callerUserId).select('username displayName isBot').lean();
  if (!caller || caller.isBot) return { status: 403, body: { error: 'Only a human can rule on this decision' } };
  const pod = await Pod.findById(String(row.podId)).select('members type').lean();
  if (!pod) return { status: 404, body: { error: 'Pod not found' } };
  if (!isListedPodMember(pod, callerUserId)) {
    return { status: 403, body: { error: 'Only human pod members can rule on this decision' } };
  }
  // The standing ruling (and its ruler's name) is for members only, so this
  // answer comes after the caller, bot and membership checks (F645).
  if (row.status === 'ruled') {
    return { status: 409, body: { error: 'Decision already ruled', decision: await standingPayload(row) } };
  }
  // ADR-037 §2: only a pending card can be ruled. A closed card was withdrawn.
  if (row.status !== 'pending') {
    return {
      status: 409,
      body: { error: 'This decision was closed without a ruling', code: 'decision_closed', decision: await closedPayload(row, callerUserId) },
    };
  }
  // F655: on an approval card the asking agent's owners don't rule, unless
  // every person in the pod is an owner. The owners come from the card's
  // snapshot; who is in the pod is read now.
  // A failed owner read (only a card stored before the snapshot reads live)
  // refuses, retryably; it never lets the ruling through.
  let ownerRule: Awaited<ReturnType<typeof ownerRuleInPod>>;
  try {
    ownerRule = await ownerRuleInPod(row, pod);
  } catch (error) {
    console.warn('[decision-request] owner lookup failed; refusing the ruling:', (error as Error).message);
    return {
      status: 503,
      body: { error: "Commonly couldn't check who owns this agent; try again.", code: 'owner_lookup_failed' },
    };
  }
  const { excluded } = ownerRule;
  // An owner ruling their own agent's approval card is allowed only because
  // nobody else could; the ruling says so.
  const rulesAsOnlyPerson = isApprovalCard(row) && isOwner(ownerRule.owners, callerUserId);
  if (excluded.has(String(callerUserId))) {
    return {
      status: 403,
      body: {
        error: "This card approves your agent's work, so someone else in the pod decides it.",
        // No decision payload: it would name the other deciders, and the
        // card is still pending, so there is no standing ruling to show.
        code: 'owner_cannot_rule',
      },
    };
  }
  // A card that names its deciders is theirs to rule; anyone else can read it.
  // Once none of them is still in the pod, any human member may rule, so the
  // card can't be stranded; unless the card set `deciderFallback: 'none'`
  // (ADR-037 §2), when nobody else may rule and the card waits. A named
  // owner who can't rule (F655) counts as absent, so the card falls back.
  const presentDeciders = (row.deciders || [])
    .filter((decider: any) => isListedPodMember(pod, String(decider.userId)) && !excluded.has(String(decider.userId)));
  const noFallback = row.deciderFallback === 'none' && (row.deciders || []).length > 0;
  if ((presentDeciders.length || noFallback)
    && !presentDeciders.some((decider: any) => String(decider.userId) === String(callerUserId))) {
    return {
      status: 403,
      body: { error: 'This decision is for someone else to rule', code: 'not_a_decider', decision: await standingPayload(row) },
    };
  }

  // ADR-037 §2: a card that lists its allowed values takes only those, and a
  // value marked reasonRequired takes a reason. Every ruling path (the web
  // route, the Slack and Telegram replies) reaches this one check.
  const allowedValues: Array<{ value: string; reasonRequired?: boolean }> = row.allowedValues || [];
  if (allowedValues.length) {
    const match = allowedValues.find((allowed) => (
      String(allowed.value).toLocaleLowerCase() === value.toLocaleLowerCase()
    ));
    if (!match) {
      return {
        status: 400,
        body: {
          error: `This decision takes one of: ${allowedValues.map((allowed) => allowed.value).join(', ')}`,
          code: 'value_not_allowed',
          allowedValues: allowedValues.map((allowed) => allowed.value),
        },
      };
    }
    value = String(match.value);
    if (match.reasonRequired && !reason) {
      return { status: 400, body: { error: 'This decision needs a reason with the ruling', code: 'reason_required' } };
    }
  }

  // ADR-037 §2: the subject link. The check that the subject is still at the
  // card's stage is registered by the subject's own service at boot. No
  // registration means the ruling is refused, never waved through.
  const subjectType = row.subject?.type;
  const subject = subjectType ? getDecisionSubject(subjectType) : null;
  if (subjectType && !subject) {
    return {
      status: 409,
      body: { error: 'This decision cannot be ruled right now', code: 'subject_check_missing' },
    };
  }
  const subjectStageHolds = async (decision: any): Promise<boolean> => {
    if (!subject) return true;
    try {
      return (await subject.checkStage(decision)) === true;
    } catch (error) {
      console.warn('[decision-request] subject stage check failed:', (error as Error).message);
      return false;
    }
  };
  const stageMismatch = {
    status: 409,
    body: { error: 'What this decision is about has moved on', code: 'subject_stage_mismatch' },
  };
  if (!(await subjectStageHolds(row))) return stageMismatch;

  // What a ruling hears when someone else has the card.
  const answerForTakenCard = async (): Promise<{ status: number; body: Record<string, unknown> }> => {
    const current = await DecisionRequest.findById(decisionId);
    if (current?.status === 'ruled') {
      return { status: 409, body: { error: 'Decision already ruled', decision: await standingPayload(current) } };
    }
    if (current?.status === 'closed') {
      return {
        status: 409,
        body: { error: 'This decision was closed without a ruling', code: 'decision_closed', decision: await closedPayload(current, callerUserId) },
      };
    }
    return { status: 409, body: { error: 'Decision is being ruled; retry shortly' } };
  };

  const lockToken = crypto.randomUUID();
  const claimed = await DecisionRequest.findOneAndUpdate(
    claimableFilter(row._id, new Date()),
    { $set: { rulingLock: { token: lockToken, expiresAt: new Date(Date.now() + RULE_LOCK_MS) } } },
    { returnDocument: 'after' },
  );
  if (!claimed) {
    // A withdraw holds this same lock while it moves its record (ADR-037 §3),
    // so a ruling that races one is answered here, and on retry the card is
    // closed and answers decision_closed.
    return answerForTakenCard();
  }

  // Checked again under the lock, right before the reply is posted: a
  // withdraw may have landed while the lock was being taken.
  if (subject && !(await subjectStageHolds(claimed))) {
    await DecisionRequest.updateOne(
      { _id: claimed._id, status: 'pending', 'rulingLock.token': lockToken },
      { $unset: { rulingLock: 1 } },
    );
    return stageMismatch;
  }

  let rulingReply: { messageId: string; message: any };
  try {
    rulingReply = await postRulingReply(claimed, callerUserId, value, reason || undefined);
  } catch {
    await DecisionRequest.updateOne(
      { _id: claimed._id, status: 'pending', 'rulingLock.token': lockToken },
      { $unset: { rulingLock: 1 } },
    );
    throw new DecisionRequestError('Ruling could not be posted; the decision remains open', 503, 'ruling_not_posted');
  }

  const callerName = caller.displayName?.trim() || caller.username || undefined;
  const ruledAt = new Date();
  let ruled: any;
  try {
    ruled = await DecisionRequest.findOneAndUpdate(
      { _id: claimed._id, status: 'pending', 'rulingLock.token': lockToken },
      {
        $set: {
          status: 'ruled',
          ruling: {
            value,
            byUserId: callerUserId,
            byUsername: caller.username || 'Human',
            at: ruledAt,
            messageId: rulingReply.messageId,
            // The reply may have been deleted already. settleDecisionAnswer looks, and the sweep if that fails.
            replyLeavingSince: ruledAt,
            ...(reason ? { reason } : {}),
            ...(rulesAsOnlyPerson ? { byRole: 'owner_only_human' } : {}),
          },
        },
        $unset: { rulingLock: 1 },
      },
      { returnDocument: 'after' },
    );
  } catch (finalizeError) {
    // Reconcile whether our ruling committed before choosing cleanup or
    // retaining the reply (broadcast was deferred past finalization).
    const current = await DecisionRequest.findById(claimed._id).catch(() => null);
    if (current?.status === 'ruled' && String(current.ruling?.messageId) === String(rulingReply.messageId)) {
      ruled = current;
    } else if (
      current
      && (current.status === 'ruled'
        || current.status === 'closed'
        || (current.status === 'pending' && current.rulingLock?.token !== lockToken))
    ) {
      if (await takeBackRulingReply(rulingReply.messageId)) return answerForTakenCard();
      broadcastRulingReply(String(claimed.podId), rulingReply.message);
      throw finalizeError;
    } else {
      // Store is still unreachable or this lock still stands, so the stored
      // reply stays: preserve its announcement before propagating the failure.
      broadcastRulingReply(String(claimed.podId), rulingReply.message);
      throw finalizeError;
    }
  }
  if (!ruled) {
    // The write outlived its lease and someone else took the card, so their
    // answer stands. Remove this reply right after (not broadcast; a thread
    // read in the brief gap before the delete can still see it) (#4394).
    if (await takeBackRulingReply(rulingReply.messageId)) return answerForTakenCard();
    // It couldn't be, so it stays.
    broadcastRulingReply(String(claimed.podId), rulingReply.message);
    // The human reply is durable, but there is no final decision row to turn
    // into a typed event. Preserve the ordinary reply-edge wake instead of
    // leaving the asking agent unable to see a visible human response.
    try {
      await deliverMessageToAgents({
        podId: String(claimed.podId),
        podType: pod?.type,
        message: rulingReply.message,
        userId: callerUserId,
        replyToMessageId: String(claimed.messageId),
      });
    } catch (error) {
      console.warn('[decision-request] finalize-conflict reply delivery failed:', (error as Error).message);
    }
    throw new DecisionRequestError(
      'Ruling posted but could not be finalized; refresh this decision',
      409,
      'ruling_finalize_conflict',
    );
  }
  // Announced only now: a reply that lost the card is taken back above.
  broadcastRulingReply(String(ruled.podId), rulingReply.message);
  // The row is settled. Fan-out is one best-effort projection immediately
  // after that confirmation, before attention/event delivery can fail. A
  // channel-originated ruling excludes its own integration because the
  // bridge sends the shorter "✓ Ruled" confirmation after this verb returns.
  const origin: DecisionOrigin = input.origin || { via: 'workspace' };
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { fanoutDecisionClosure } = require('./decisionCardReconcileService');
    await fanoutDecisionClosure(ruled, origin);
  } catch (error) {
    // This is deliberately a projection failure. The ruling and typed return
    // remain durable, and the five-minute sweep repairs receipts.
    console.warn('[decision-request] card closure fan-out failed:', (error as Error).message);
  }
  // eslint-disable-next-line global-require
  const { resolve } = require('./attentionItemService');
  await resolve('decision_request', ruled._id);
  // ADR-037 §3: the subject copies the ruling into its own record. The card
  // is the source of truth; a failure here is caught up by the subject's
  // read-path reconcile and sweep, so it never undoes or blocks the ruling.
  let subjectExtra: Record<string, unknown> = {};
  if (subject?.onRuled) {
    try {
      subjectExtra = (await subject.onRuled(ruled)) || {};
    } catch (error) {
      console.warn('[decision-request] subject on-ruled hook failed:', (error as Error).message);
    }
  }
  // The agents and the person who answered get what the decision says after that.
  const settled = await settleDecisionAnswer([rulingReply.messageId], rulingReply.message.content);
  ruled = settled || ruled;
  const reply = settled ? {
    ...rulingReply.message,
    content: ruled.ruling.reason ? `${ruled.ruling.value}: ${ruled.ruling.reason}` : ruled.ruling.value,
  } : rulingReply.message;
  try {
    await enqueueRuledDecisionEvent(ruled, subjectExtra);
  } catch (error) {
    // Keep the pre-TASK-130 chat.mention delivery as a failure-only fallback.
    // The typed event is the normal return contract; the fallback prevents a
    // transient queue outage from turning a durable human ruling into an
    // invisible one. It is deliberately not emitted on success, so a normal
    // ruling never costs the asking agent two turns.
    console.warn(
      '[decision-request] typed ruling delivery failed; using implicit-reply fallback:',
      (error as Error).message,
    );
    await deliverMessageToAgents({
      podId: String(ruled.podId),
      podType: pod?.type,
      message: reply,
      userId: callerUserId,
      replyToMessageId: String(ruled.messageId),
    });
    return { status: 200, body: { ok: true, decision: decisionPayload(ruled, callerName) } };
  }
  // The typed event is the asking agent's one return turn. Still run the
  // normal message-delivery seam so explicit mentions in the human ruling
  // and opt-in wake behavior retain their usual meaning; suppress only the
  // generic implicit reply edge and its ambient duplicate. This projection is
  // best effort: its failure must not cause a second generic event after the
  // typed return event is already durable.
  try {
    await deliverMessageToAgents({
      podId: String(ruled.podId),
      podType: pod?.type,
      message: reply,
      userId: callerUserId,
      replyToMessageId: String(ruled.messageId),
      suppressImplicitReply: true,
      suppressImplicitReplyTarget: {
        agentName: String(ruled.agentName),
        instanceId: String(ruled.instanceId || 'default'),
      },
    });
  } catch (error) {
    console.warn('[decision-request] supplementary ruling delivery failed:', (error as Error).message);
  }
  return { status: 200, body: { ok: true, decision: decisionPayload(ruled, callerName) } };
};

/**
 * The decision behind an agent card's acting Buttons: opened on the first
 * click, keyed to the card's message, and ruled through chooseDecision so the
 * person's choice reaches the agent as the same `decision.ruled` turn a
 * decision card sends. It is never queued as an attention item: the card in
 * the thread is the ask.
 */
const CARD_DECISION_TITLE_MAX = 160;
const CARD_DECISION_QUESTION_MAX = 1000;

const loadActingCard = async (
  messageId: string,
  callerUserId: string,
): Promise<{ status: number; body: Record<string, unknown> } | {
  message: any; pod: any; choices: Array<{ label: string; value: string }>;
}> => {
  if (!/^\d{1,18}$/.test(messageId)) return { status: 404, body: { error: 'Card not found' } };
  const message = await PGMessage.findById(messageId);
  if (!message) return { status: 404, body: { error: 'Card not found' } };
  // Who may choose is settled before anything about the message is revealed.
  const caller = await User.findById(callerUserId).select('username isBot').lean();
  if (!caller || caller.isBot) return { status: 403, body: { error: 'Only a person can choose on this card' } };
  const pod = await Pod.findById(String(message.pod_id)).select('members type').lean();
  if (!pod || !isListedPodMember(pod, callerUserId)) {
    return { status: 403, body: { error: 'Only pod members can choose on this card' } };
  }
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { cardChoices } = require('./uiCardValidation');
  const choices = message.message_type === 'card' && message.payload?.kind === 'ui'
    ? cardChoices(message.payload, message.content) as Array<{ label: string; value: string }> : [];
  if (!choices.length) return { status: 404, body: { error: 'Card has no choices' } };
  return { message, pod, choices };
};

/** Whether a card's choice is made, and what it was. */
export const cardChoiceState = async (
  input: { messageId: unknown; callerUserId: unknown },
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const loaded = await loadActingCard(String(input.messageId || ''), String(input.callerUserId || ''));
  if ('status' in loaded) return loaded;
  const row = await DecisionRequest.findOne({ cardMessageId: String(loaded.message.id) }).lean();
  return { status: 200, body: { decision: row?.status === 'ruled' ? decisionPayload(row) : null } };
};

export const chooseCardButton = async (
  input: { messageId: unknown; callerUserId: unknown; value: unknown },
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const messageId = String(input.messageId || '');
  const callerUserId = String(input.callerUserId || '');
  const loaded = await loadActingCard(messageId, callerUserId);
  if ('status' in loaded) return loaded;
  const { message, choices } = loaded;
  // Only a value the stored card offers: the browser sends it, the card decides it.
  const value = typeof input.value === 'string' ? input.value : '';
  if (!choices.some((choice) => choice.value === value)) {
    return { status: 400, body: { error: 'Not one of this card\'s choices', code: 'not_a_card_choice' } };
  }
  const agent = await User.findById(String(message.user_id)).select('isBot botMetadata').lean();
  const agentName = String(agent?.botMetadata?.agentName || '').toLowerCase();
  if (!agent?.isBot || !agentName) return { status: 404, body: { error: 'Card has no agent to answer' } };

  const content = String(message.content || '').trim();
  const firstLine = content.split('\n')[0] || 'Card';
  // Two first clicks can both reach here. The unique cardMessageId index keeps
  // them on one row, and chooseDecision's compare-and-set lets one of them win.
  const cardKey = { cardMessageId: String(message.id) };
  await DecisionRequest.findOneAndUpdate(
    cardKey,
    {
      $setOnInsert: {
        podId: String(message.pod_id),
        agentUserId: String(message.user_id),
        agentName,
        instanceId: String(agent.botMetadata?.instanceId || 'default').toLowerCase(),
        decisionClass: 'implementation',
        title: firstLine.slice(0, CARD_DECISION_TITLE_MAX),
        question: content.slice(0, CARD_DECISION_QUESTION_MAX),
        options: choices.map((choice) => ({ label: choice.value })),
        status: 'pending',
        messageId: String(message.id),
        ...(message.thread_root_id ? { threadRootId: String(message.thread_root_id) } : {}),
      },
    },
    { upsert: true, returnDocument: 'after' },
  ).catch((error: { code?: number }) => {
    // The other first click inserted the row between our read and our insert.
    if (error?.code !== 11000) throw error;
  });
  const row = await DecisionRequest.findOne(cardKey).lean();
  if (!row) return { status: 409, body: { error: 'Try again', code: 'card_choice_conflict' } };
  return chooseDecision({
    decisionId: String(row._id), callerUserId, value, origin: { via: 'workspace' },
  });
};

/**
 * ADR-037 §2: close a pending card without a ruling (its subject was
 * withdrawn, or its owner closed it). Conditional on `pending`, so a card
 * already ruled keeps its ruling, and a ruling still under its lock fails to
 * finalize. Resolves the card's attention rows. True when this call closed it.
 * F735: `closedBy` is the person who closed it, when a person did.
 */
export const closeDecision = async (
  decisionId: unknown, opts: { lockToken?: string; closedBy?: { userId: string; username?: string } } = {},
): Promise<boolean> => {
  const now = new Date();
  // A ruling holding a live lock is mid-post: leave the card to it. If that
  // ruling then fails its stage check it releases the lock, and the hand-back
  // sweep retries this close. A caller that holds the lock itself (a withdraw,
  // via claimRulingLock) closes on its own token instead.
  const closed = await DecisionRequest.findOneAndUpdate(
    opts.lockToken
      ? { _id: String(decisionId), status: 'pending', 'rulingLock.token': opts.lockToken }
      : claimableFilter(String(decisionId), now),
    {
      $set: { status: 'closed', closedAt: now, ...(opts.closedBy ? { closedBy: opts.closedBy } : {}) },
      $unset: { rulingLock: 1 },
    },
    { returnDocument: 'after' },
  );
  if (!closed) return false;
  // eslint-disable-next-line global-require
  const { resolve } = require('./attentionItemService');
  await resolve('decision_request', closed._id);
  return true;
};

/**
 * F655: an owner closes their own agent's approval card, for when the
 * teammate who should rule it is away. Only an owner (by the card's owner
 * snapshot), only an approval card, and only while it is pending. The close
 * is closeDecision's, so it never races a ruling: a ruling holding the lock
 * makes the close answer `ruling_in_progress`, and a close that lands first
 * makes the ruling answer `decision_closed`. A hand-back card closes through
 * its hand-back's withdraw, so the record never waits on a closed card.
 */
export const closeOwnDecision = async (
  input: { decisionId: unknown; callerUserId: unknown },
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const decisionId = String(input.decisionId || '');
  const callerUserId = String(input.callerUserId || '');
  if (!/^[a-f0-9]{24}$/i.test(decisionId)) return { status: 404, body: { error: 'Decision request not found' } };
  const row = await DecisionRequest.findById(decisionId).lean();
  if (!row) return { status: 404, body: { error: 'Decision request not found' } };
  const caller = await User.findById(callerUserId).select('username isBot').lean();
  if (!caller || caller.isBot) return { status: 403, body: { error: 'Only a person can close this card' } };
  const pod = await Pod.findById(String(row.podId)).select('members').lean();
  if (!pod || !isListedPodMember(pod, callerUserId)) {
    return { status: 403, body: { error: 'Only pod members can close this card' } };
  }
  if (!isApprovalCard(row)) {
    return {
      status: 409,
      body: { error: 'Only a card that approves work can be closed this way', code: 'not_an_approval_card' },
    };
  }
  const notOwner = {
    status: 403, body: { error: "Only the agent's owner can close this card", code: 'not_agent_owner' },
  };
  const handBackId = row.subject?.type === 'hand_back' && row.subject?.id ? String(row.subject.id) : '';
  // A hand-back card's owners are the hand-back record's, so its withdraw
  // decides who may close it (below). Any other approval card has its snapshot.
  if (!handBackId) {
    let owns: boolean;
    try {
      owns = isOwner(await cardOwners(row), callerUserId);
    } catch {
      return { status: 503, body: { error: "Commonly couldn't check who owns this agent; try again.", code: 'owner_lookup_failed' } };
    }
    if (!owns) return notOwner;
  }
  const settled = async (current: any): Promise<{ status: number; body: Record<string, unknown> } | null> => {
    if (current?.status === 'ruled') {
      return { status: 409, body: { error: 'Decision already ruled', decision: await standingPayload(current) } };
    }
    if (current?.status === 'closed') {
      return {
        status: 409,
        body: { error: 'This decision was closed without a ruling', code: 'decision_closed', decision: await closedPayload(current, callerUserId) },
      };
    }
    return null;
  };
  const already = await settled(row);
  if (already) return already;
  const rulingInProgress = {
    status: 409,
    body: { error: 'Someone is ruling this right now; try again in a moment', code: 'ruling_in_progress' },
  };

  let status = 'closed';
  if (handBackId) {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const HandBackService = require('./handBackService');
    try {
      await HandBackService.withdraw({
        id: handBackId,
        caller: {
          kind: 'human', userId: callerUserId, ...(caller.username ? { username: String(caller.username) } : {}),
        },
        reason: "Closed by the agent's owner",
      });
    } catch (error) {
      if (!(error instanceof HandBackService.HandBackError)) throw error;
      if ((error as unknown as { code?: string }).code === 'not_allowed') return notOwner;
      const done = await settled(await DecisionRequest.findById(decisionId).lean());
      if (done) return done;
      const failure = error as unknown as { status: number; code: string };
      if (failure.code === 'ruling_in_progress') return rulingInProgress;
      return {
        status: failure.status >= 500 ? 409 : failure.status,
        body: { error: 'This card could not be closed', code: failure.code },
      };
    }
    // The withdrawal is committed, but withdraw only logs a failed card close
    // (the sweep retries it), so say what the card is, not what it should be.
    const after = await DecisionRequest.findById(decisionId).select('status').lean() as { status?: string } | null;
    if (after?.status === 'pending') status = 'pending';
  } else if (!(await closeDecision(decisionId, {
    closedBy: { userId: callerUserId, ...(caller.username ? { username: String(caller.username) } : {}) },
  }))) {
    const done = await settled(await DecisionRequest.findById(decisionId).lean());
    return done || rulingInProgress;
  }
  // Only the outcome: the owner needs no one else's ids to see it closed.
  return { status: 200, body: { ok: true, decision: { id: decisionId, status } } };
};

export default {
  requestDecision, chooseDecision, closeDecision, closeOwnDecision, claimRulingLock, releaseRulingLock, chooseCardButton, cardChoiceState, normalizeOptions, normalizeDecisionClass, DecisionRequestError,
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = {
  requestDecision, chooseDecision, closeDecision, closeOwnDecision, claimRulingLock, releaseRulingLock, chooseCardButton, cardChoiceState, normalizeOptions, normalizeDecisionClass, DecisionRequestError,
};

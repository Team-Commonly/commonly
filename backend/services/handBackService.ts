/**
 * ADR-037 (F654): review before the PR, and a hand-back a named teammate
 * accepts or refuses.
 *
 * An agent sends a plan to one named person (plan-send). Once that person
 * accepts it, the agent does the work and hands back what was asked, planned,
 * changed, checked and left unverified (hand-back). The same person accepts or
 * refuses that with a reason, and on accept an optional next agent receives
 * `handback.received` carrying all five fields.
 *
 * User space on the kernel: the record is the `hand_backs` table
 * (repositories/handBackRepository.ts), and each review is an ordinary
 * decision card driven through decisionRequestService, with the four ADR-037
 * card extensions and a `hand_back` subject whose stage check and on-ruled
 * hook this module registers at boot (registerHandBackSubject, server.ts).
 *
 * The Mongo card is the source of truth for a verdict. Its copy into the
 * record (applyRuling) is a compare-and-set that every read and a scheduler
 * sweep repeat, so a failed copy is caught up and never doubled.
 */
import crypto from 'crypto';
import { registerDecisionSubject } from './decisionSubjectRegistry';
import { resolveAgentDisplayLabel } from '../utils/agentDisplayLabel';
import { composeHandBackOverdueNotice } from './handBackOverdueCopy';
import { refuseIfPodClosed } from './podWriteFence';
import type {
  HandBackRecord, HandBackRuling, HandBackStatus, OverdueStage,
} from '../repositories/handBackRepository';

/* eslint-disable @typescript-eslint/no-require-imports, global-require */
const repo = require('../repositories/handBackRepository');
const mongoose = require('mongoose');
const DecisionRequest = require('../models/DecisionRequest');
const Pod = require('../models/Pod');
const User = require('../models/User');
const Task = require('../models/Task');
const AgentEvent = require('../models/AgentEvent');
const { AgentInstallation } = require('../models/AgentRegistry');
const { isListedPodMember } = require('../utils/isPodMember');
const agentWorkState = require('./agentWorkState');
/* eslint-enable @typescript-eslint/no-require-imports, global-require */

export const SUBJECT_TYPE = 'hand_back';

export class HandBackError extends Error {
  status: number;

  code: string;

  detail?: Record<string, unknown>;

  constructor(message: string, status: number, code: string, detail?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

// The record's own text caps (ADR-037 §8 leaves them to this PR). The cards
// reuse DecisionRequest's question (1000) and context (2000) limits and show a
// bounded summary; the full record is what the hand-back card renders.
export const CAPS = {
  askedText: 2000,
  plan: 4000,
  listItems: 20,
  itemText: 500,
} as const;

const OBJECT_ID = /^[a-f0-9]{24}$/i;
const CHANGED_KINDS = ['pr', 'commit', 'file', 'message', 'url'] as const;
// agentAnswerService.WAKE_TYPES: the event types that wake an agent on a message.
const WAKE_TYPES = ['chat.mention', 'thread.mention', 'message.posted'];
const DM_POD_TYPES = new Set(['agent-room', 'agent-dm']);
const VERDICTS = ['Accept', 'Refuse'] as const;
const CARD_VALUES = VERDICTS.map((value) => ({ value, reasonRequired: true }));
// How long a withdrawn record's card is re-checked by the sweep.
const WITHDRAWN_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;
// The sweep retries an unstamped handback.received only after this long, so
// the ruling's own writer has time to enqueue and stamp it first.
const RECEIVED_GRACE_MS = 2 * 60 * 1000;
// ADR-037 §3 overdue cards: how long a plan or result card may wait for its
// ruling before the requester and the reviewer are told. HAND_BACK_OVERDUE_HOURS,
// clamped to 1-720; unset or unreadable means 48.
const OVERDUE_DEFAULT_HOURS = 48;
const OVERDUE_MIN_HOURS = 1;
const OVERDUE_MAX_HOURS = 720;
// The status each stage waits in. A record anywhere else has moved on.
const OVERDUE_WAITS_IN: Record<OverdueStage, HandBackStatus> = { plan: 'plan_sent', result: 'handed_back' };
// A stage that had already waited this long past the overdue time when the
// sweep first saw it is left alone: the first sweep after this ships would
// otherwise mail about every long-abandoned card at once.
const OVERDUE_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
// How many open overdue rows the stale-row pass reads per sweep.
const STALE_OVERDUE_BATCH = 200;
// How long a record may wait for its card's id before recovery treats the
// card post as failed. A post is one chat write and one Mongo insert, each
// bounded by its driver's timeouts (well under a minute together), so five
// minutes is far past any post still in flight: recovery never undoes a post
// that could still land. A card that does land later finds its record moved
// and is closed by its poster (attachPostedCard).
const CARD_POST_GRACE_MS = 5 * 60 * 1000;

const fail = (message: string, status: number, code: string, detail?: Record<string, unknown>): never => {
  throw new HandBackError(message, status, code, detail);
};

// F655: the card's owner read and the record's can disagree (a reinstall
// since the plan, or an install that is neither active nor uninstalled), and
// then the card refuses the named reviewer as an owner. Answer in the
// hand-back's own terms, so the agent picks another reviewer instead of
// retrying a card that can't post.
const reviewerIsOwner = (error: unknown, message: string): void => {
  if ((error as { code?: string } | null)?.code === 'decider_is_owner') {
    fail(message, 400, 'reviewer_ineligible', { reason: 'is_owner' });
  }
};

const text = (value: unknown, field: string, max: number, { required = true } = {}): string => {
  if (value === undefined || value === null) {
    if (required) fail(`${field} is required`, 400, 'invalid_hand_back', { field });
    return '';
  }
  if (typeof value !== 'string') return fail(`${field} must be a string`, 400, 'invalid_hand_back', { field });
  const trimmed = value.trim();
  if (required && !trimmed) fail(`${field} is required`, 400, 'invalid_hand_back', { field });
  if (trimmed.length > max) fail(`${field} must be at most ${max} characters`, 400, 'invalid_hand_back', { field });
  return trimmed;
};

const plainObject = (value: unknown, field: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return fail(`${field} must be an object`, 400, 'invalid_hand_back', { field });
  }
  return value as Record<string, unknown>;
};

const closedKeys = (value: Record<string, unknown>, allowed: string[], field: string): void => {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length) fail(`Unsupported ${field} fields: ${extra.join(', ')}`, 400, 'unsupported_fields', { field, extra });
};

const list = <T>(
  value: unknown, field: string, { min = 0 }: { min?: number }, item: (raw: Record<string, unknown>, index: number) => T,
): T[] => {
  if (!Array.isArray(value)) return fail(`${field} must be an array`, 400, 'invalid_hand_back', { field });
  if (value.length < min || value.length > CAPS.listItems) {
    fail(`${field} must have ${min} to ${CAPS.listItems} entries`, 400, 'invalid_hand_back', { field });
  }
  return value.map((raw, index) => item(plainObject(raw, `${field}[${index}]`), index));
};

const bound = (value: string, max: number): string => (value.length <= max ? value : `${value.slice(0, max - 1)}…`);

const isHuman = (user: any): boolean => Boolean(user && !user.isBot);

const usersById = async (ids: Array<string | null | undefined>): Promise<Map<string, any>> => {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id) && OBJECT_ID.test(String(id))))];
  if (!wanted.length) return new Map();
  const users = await User.find({ _id: { $in: wanted } }).select('_id username displayName isBot botMetadata').lean();
  return new Map(users.map((user: any) => [String(user._id), user]));
};

/** A bot's human owner in this pod: its installation's installer, else its ownerUserId. */
const humanOwnerOfBot = async (bot: any, podId: string): Promise<string | null> => {
  const agentName = String(bot?.botMetadata?.agentName || '').toLowerCase();
  const instanceId = String(bot?.botMetadata?.instanceId || 'default');
  const candidates: string[] = [];
  if (agentName) {
    const installation = await AgentInstallation.findOne({
      podId, agentName, instanceId, status: { $ne: 'uninstalled' },
    }).select('installedBy').lean();
    if (installation?.installedBy) candidates.push(String(installation.installedBy));
  }
  if (bot?.botMetadata?.ownerUserId) candidates.push(String(bot.botMetadata.ownerUserId));
  const people = await usersById(candidates);
  return candidates.find((id) => isHuman(people.get(id))) || null;
};

interface Author {
  agentUserId: string;
  agentName: string;
  instanceId: string;
  displayName?: string;
  installationConfig?: Record<string, unknown> | null;
  // F731: on a public seat's turn that its owner didn't wake (F145's marker
  // on the spawn credential), the events that woke it. A stranger may have
  // steered that turn. Absent or null on every other caller.
  strangerTurnEventIds?: string[] | null;
}

/** ADR-037 §4: both owner sources, each kept only when it names a person. */
const resolveOwners = async (author: Author, podId: string): Promise<{
  ownerInstalledBy: string | null; ownerUserId: string | null;
}> => {
  const [installation, agent] = await Promise.all([
    AgentInstallation.findOne({
      podId, agentName: author.agentName, instanceId: author.instanceId, status: 'active',
    }).select('installedBy').lean(),
    User.findById(author.agentUserId).select('isBot botMetadata').lean(),
  ]);
  const installedBy = installation?.installedBy ? String(installation.installedBy) : null;
  const ownerUserId = agent?.botMetadata?.ownerUserId ? String(agent.botMetadata.ownerUserId) : null;
  const people = await usersById([installedBy, ownerUserId]);
  // ADR-004 C1: installedBy can be the agent itself, which isn't a person.
  const owners = {
    ownerInstalledBy: installedBy && isHuman(people.get(installedBy)) ? installedBy : null,
    ownerUserId: ownerUserId && isHuman(people.get(ownerUserId)) ? ownerUserId : null,
  };
  if (!owners.ownerInstalledBy && !owners.ownerUserId) {
    fail("This agent's owner isn't a person Commonly can name, so it can't send a plan for review",
      422, 'owner_unresolved');
  }
  return owners;
};

type Requester = {
  requesterUserId: string;
  requesterAgentUserId?: string;
  provenance: 'message' | 'task' | 'owner';
  sourceMessageId?: string;
  // Set when a redo keeps who asked from the refused attempt it replaces.
  inheritedFrom?: HandBackRecord;
};

/**
 * F731: a refused attempt's redo on a stranger's turn. The refusal wakes the
 * agent with decision.ruled, which carries no message, so the redo can't cite
 * who asked. It keeps the refused attempt's requester instead, but only on the
 * turn that refusal's ruling woke, so a stranger can't reach back to an old
 * record. A withdrawn attempt has no ruling, and gets nothing here.
 */
const inheritFromRuling = async (input: {
  author: Author; podId: string; turnEventIds: string[]; prior?: HandBackRecord | null;
}): Promise<Requester | null> => {
  const { author, podId, turnEventIds, prior } = input;
  if (!prior?.asked?.requesterUserId || !turnEventIds.length) return null;
  const decisionId = prior.status === 'plan_refused' ? prior.planDecisionId
    : prior.status === 'refused' ? prior.handbackDecisionId : null;
  if (!decisionId) return null;
  const ruled = await AgentEvent.exists({
    _id: { $in: turnEventIds },
    agentName: author.agentName,
    instanceId: author.instanceId,
    podId,
    type: 'decision.ruled',
    status: { $in: ['delivered', 'acked'] },
    'payload.decisionId': String(decisionId),
  });
  if (!ruled) return null;
  const { asked } = prior;
  return {
    requesterUserId: asked.requesterUserId,
    ...(asked.requesterAgentUserId ? { requesterAgentUserId: asked.requesterAgentUserId } : {}),
    provenance: asked.provenance,
    ...(asked.sourceMessageId ? { sourceMessageId: asked.sourceMessageId } : {}),
    inheritedFrom: prior,
  };
};

/**
 * ADR-037 §3: the requester is derived, never chosen by the agent. A message
 * delivered to this agent as a wake, else the task's creator, else the owner.
 */
const resolveRequester = async (input: {
  author: Author; podId: string; sourceMessageId: string; task: any; owners: { ownerInstalledBy: string | null; ownerUserId: string | null };
  prior?: HandBackRecord | null;
}): Promise<Requester> => {
  const { author, podId, sourceMessageId, task, owners, prior } = input;
  const unresolved = (): never => fail(
    "Commonly couldn't find the person this work is for", 422, 'requester_unresolved',
  );
  // F731: on a stranger's public turn, who asked is someone whose message woke
  // this turn. A plan with no source would fall back to the owner, and a task
  // or an older message names someone the stranger picked, so either way the
  // stranger could review their own plan.
  const turnEventIds = author.strangerTurnEventIds;
  if (turnEventIds && !sourceMessageId) {
    // The one exception: the redo of a refused attempt, on the turn that
    // refusal woke. It keeps who asked from the attempt it replaces, which a
    // message of that person's woke, and goes back to the same reviewer.
    const inherited = await inheritFromRuling({ author, podId, turnEventIds, prior });
    if (inherited) return inherited;
    fail('On a public seat a plan must cite the message that asked for this work: pass asked.sourceMessageId',
      400, 'source_required');
  }
  const personOrOwner = async (userId: string) => {
    const user = (await usersById([userId])).get(userId);
    if (!user) return unresolved();
    if (!user.isBot) return { requesterUserId: userId };
    const owner = await humanOwnerOfBot(user, podId);
    if (!owner) return unresolved();
    return { requesterUserId: owner, requesterAgentUserId: userId };
  };

  if (sourceMessageId) {
    // A post comment wakes its agent with the comment's id and no message id
    // (postController), its author as the event's userId. So a comment is cited
    // by that id, stored as an ObjectId or a string.
    const commentId = OBJECT_ID.test(sourceMessageId) ? sourceMessageId.toLowerCase() : '';
    const byComment = commentId
      ? [{ 'payload.thread.commentId': { $in: [commentId, new mongoose.Types.ObjectId(commentId)] } }]
      : [];
    const event = await AgentEvent.findOne({
      agentName: author.agentName,
      instanceId: author.instanceId,
      podId,
      type: { $in: WAKE_TYPES },
      status: { $in: ['delivered', 'acked'] },
      deliveryMode: { $ne: 'digest' },
      $or: [{ 'payload.messageId': sourceMessageId }, { 'payload.coalesced.messageId': sourceMessageId }, ...byComment],
      ...(turnEventIds ? { _id: { $in: turnEventIds } } : {}),
    }).select('payload').lean();
    if (!event && turnEventIds) {
      fail('On a public seat a plan can cite only a message that woke this turn', 400, 'source_not_in_turn');
    }
    if (!event) {
      return fail('That message was not delivered to this agent, so it cannot name who asked',
        400, 'source_not_delivered');
    }
    const payload = event.payload || {};
    const isComment = Boolean(commentId) && String(payload.thread?.commentId || '').toLowerCase() === commentId;
    const entry = String(payload.messageId) === sourceMessageId || isComment
      ? payload
      : (payload.coalesced || []).find((item: any) => String(item?.messageId) === sourceMessageId);
    const authorId = entry?.userId ? String(entry.userId) : '';
    if (!authorId) return unresolved();
    return { ...(await personOrOwner(authorId)), provenance: 'message', sourceMessageId: isComment ? commentId : sourceMessageId };
  }
  // A task the author agent made itself says nothing about who asked: that
  // falls through to the owner, and the card says so.
  if (task?.createdByUserId && String(task.createdByUserId) !== author.agentUserId) {
    return { ...(await personOrOwner(String(task.createdByUserId))), provenance: 'task' };
  }
  const owner = owners.ownerInstalledBy || owners.ownerUserId;
  if (!owner) return unresolved();
  return { requesterUserId: owner, provenance: 'owner' };
};

type ReviewerRefusal = 'not_a_person' | 'not_a_member' | 'is_requester' | 'is_owner';

/** ADR-037 §4: the reviewer rule, enforced here before anything is posted. */
const checkReviewer = async (input: {
  pod: any; reviewerUserId: string; requesterUserId: string; owners: { ownerInstalledBy: string | null; ownerUserId: string | null };
}): Promise<void> => {
  const { pod, reviewerUserId, requesterUserId, owners } = input;
  const memberIds = (pod.members || []).map((member: any) => String(member?._id || member));
  const people = await User.find({ _id: { $in: memberIds }, isBot: { $ne: true } }).select('_id').lean();
  const excluded = new Set([requesterUserId, owners.ownerInstalledBy, owners.ownerUserId].filter(Boolean).map(String));
  const eligible = people
    .map((person: any) => String(person._id))
    .filter((id: string) => isListedPodMember(pod, id) && !excluded.has(id));
  if (!eligible.length) {
    fail('Nobody in this pod can review it: invite a reviewer into the pod', 409, 'no_eligible_reviewer');
  }
  if (eligible.includes(reviewerUserId)) return;
  let reason: ReviewerRefusal;
  const reviewer = (await usersById([reviewerUserId])).get(reviewerUserId);
  if (!reviewer || reviewer.isBot) reason = 'not_a_person';
  else if (!isListedPodMember(pod, reviewerUserId)) reason = 'not_a_member';
  else if (reviewerUserId === requesterUserId) reason = 'is_requester';
  else reason = 'is_owner';
  fail('The reviewer must be a person in this pod other than who asked and the agent\'s owner',
    400, 'reviewer_ineligible', { reason });
};

const usernameOf = async (userId: string | null | undefined): Promise<string> => {
  if (!userId) return '';
  return String((await usersById([userId])).get(userId)?.username || '');
};

const provenanceLine = async (asked: HandBackRecord['asked'], taskId: string | null): Promise<string> => {
  const who = await usernameOf(asked.requesterUserId);
  const handle = who ? `@${who}` : 'a person';
  const viaAgent = asked.requesterAgentUserId ? ' (through their agent)' : '';
  if (asked.provenance === 'message') return `Requester: ${handle}${viaAgent}, from the message that asked.`;
  if (asked.provenance === 'task') return `Requester: ${handle}${viaAgent}, who created task ${taskId}.`;
  return `Requester: the agent's owner (${handle}), no source message.`;
};

// The card's context limit (DecisionRequest). The requester line goes first,
// so a long ask is what gets shortened, never who asked; the record keeps the
// whole ask.
const CONTEXT_MAX = 2000;
const planContext = async (asked: HandBackRecord['asked'], taskId: string | null): Promise<string> => {
  const provenance = await provenanceLine(asked, taskId);
  const prefix = `${provenance}\n\nAsked: `;
  return `${prefix}${bound(asked.text, Math.max(CONTEXT_MAX - prefix.length, 1))}`;
};

const OPTIONS = [
  { label: 'Accept', description: 'Go ahead. Say why.' },
  { label: 'Refuse', description: 'Stop here. Say why.' },
];

/** Plan-send (ADR-037 §5): create the record, then its plan card. */
export const sendPlan = async (input: {
  author: Author;
  podId: string;
  body: Record<string, unknown>;
}): Promise<Record<string, unknown>> => {
  const { author, podId } = input;
  const body = plainObject(input.body || {}, 'body');
  closedKeys(body, ['reviewerUserId', 'asked', 'plan', 'threadRootId', 'next', 'supersedes'], 'plan');
  const reviewerRaw = text(body.reviewerUserId, 'reviewerUserId', 24);
  if (!OBJECT_ID.test(reviewerRaw)) fail('reviewerUserId must be a user id', 400, 'invalid_hand_back');
  // Stored ids are lowercase hex; compare, store and post in that form.
  const reviewerUserId = reviewerRaw.toLowerCase();
  const askedRaw = plainObject(body.asked, 'asked');
  closedKeys(askedRaw, ['text', 'sourceMessageId', 'taskId'], 'asked');
  const askedText = text(askedRaw.text, 'asked.text', CAPS.askedText);
  const sourceMessageId = text(askedRaw.sourceMessageId, 'asked.sourceMessageId', 64, { required: false });
  const taskId = text(askedRaw.taskId, 'asked.taskId', 128, { required: false });
  const planText = text(body.plan, 'plan', CAPS.plan);
  const threadRootId = text(body.threadRootId, 'threadRootId', 32, { required: false }) || null;
  const supersedes = text(body.supersedes, 'supersedes', 64, { required: false }) || null;
  let nextInput: { agentName: string; instanceId: string } | null = null;
  if (body.next !== undefined && body.next !== null) {
    const raw = plainObject(body.next, 'next');
    closedKeys(raw, ['agentName', 'instanceId'], 'next');
    // The same instance-id form the installer stores (registry helpers).
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { normalizeInstanceId } = require('../routes/registry/helpers');
    nextInput = {
      agentName: text(raw.agentName, 'next.agentName', 120).toLowerCase(),
      instanceId: normalizeInstanceId(text(raw.instanceId, 'next.instanceId', 120, { required: false }) || 'default'),
    };
  }

  const pod = await Pod.findById(podId).select('_id type members').lean();
  if (!pod) fail('Pod not found', 404, 'pod_not_found');
  // ADR-037 §4: a DM pod holds two members, so it can never supply a reviewer.
  if (DM_POD_TYPES.has(String(pod.type))) {
    fail('Nobody in this pod can review it: invite a reviewer into the pod', 409, 'no_eligible_reviewer');
  }
  const owners = await resolveOwners(author, podId);
  let task: any = null;
  if (taskId) {
    task = await Task.findOne({ podId, taskId }).select('taskId createdByUserId').lean();
    if (!task) fail('No task with that id in this pod', 400, 'task_not_found');
  }
  // The record a redo replaces is checked first: on a stranger's turn it may
  // name who asked (inheritFromRuling).
  let prior: HandBackRecord | null = null;
  if (supersedes) {
    prior = await repo.findById(supersedes);
    if (!prior || prior.podId !== podId || prior.authorAgentUserId !== author.agentUserId
      || !['plan_refused', 'refused', 'withdrawn'].includes(prior.status)) {
      fail('supersedes must name a refused or withdrawn record of yours in this pod', 400, 'invalid_supersedes');
    }
  }
  const requester = await resolveRequester({ author, podId, sourceMessageId, task, owners, prior });
  if (requester.inheritedFrom && requester.inheritedFrom.reviewerUserId !== reviewerUserId) {
    fail('A redo of a refused attempt goes back to the reviewer who refused it', 400, 'invalid_supersedes');
  }
  let next: HandBackRecord['next'] = null;
  if (nextInput) {
    const installed = await AgentInstallation.findOne({
      podId, agentName: nextInput.agentName, instanceId: nextInput.instanceId, status: 'active',
    }).select('_id').lean();
    if (!installed) fail('The next agent must be installed in this pod', 400, 'next_not_installed');
    const nextUser = await User.findOne({
      isBot: true, 'botMetadata.agentName': nextInput.agentName, 'botMetadata.instanceId': nextInput.instanceId,
    }).select('_id').lean();
    next = { agentUserId: nextUser?._id ? String(nextUser._id) : null, ...nextInput };
  }
  await checkReviewer({ pod, reviewerUserId, requesterUserId: requester.requesterUserId, owners });

  const asked: HandBackRecord['asked'] = {
    text: askedText,
    requesterUserId: requester.requesterUserId,
    ...(requester.requesterAgentUserId ? { requesterAgentUserId: requester.requesterAgentUserId } : {}),
    provenance: requester.provenance,
    ...(requester.provenance === 'message' && requester.sourceMessageId
      ? { sourceMessageId: requester.sourceMessageId } : {}),
  };
  const id = crypto.randomUUID();
  const now = new Date();
  // F718: a pod being deleted takes no new writes (podWriteFence). The record
  // names a person, so one written after the delete's final scan would go
  // uncounted.
  await refuseIfPodClosed(podId);
  // The record goes first, so a card never exists without one. If the card
  // can't be posted, the card-less record is removed again.
  await repo.insertPlan({
    id, podId, threadRootId, taskId: taskId || null, authorAgentUserId: author.agentUserId,
    agentName: author.agentName, instanceId: author.instanceId, ...owners, asked, reviewerUserId,
    plan: { text: planText }, next, supersedes, now,
  });
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { requestDecision } = require('./decisionRequestService');
  let card: Record<string, unknown>;
  try {
    card = await requestDecision({
      podId,
      agentUserId: author.agentUserId,
      agentName: author.agentName,
      instanceId: author.instanceId,
      displayName: author.displayName,
      installationConfig: author.installationConfig || null,
      decisionClass: 'implementation',
      title: bound(`Plan for review: ${askedText.split('\n')[0]}`, 160),
      question: bound(planText, 1000),
      context: await planContext(asked, taskId || null),
      options: OPTIONS,
      ...(threadRootId ? { threadRootId } : {}),
      deciderUserIds: [reviewerUserId],
      // F655: a plan card approves the agent's work, so its owners never rule it.
      independentReview: true,
      internal: {
        allowedValues: CARD_VALUES,
        deciderFallback: 'none',
        subject: { type: SUBJECT_TYPE, id, stage: 'plan' },
        metadata: { kind: 'hand-back', handBackId: id, stage: 'plan' },
      },
    });
  } catch (error) {
    await repo.deleteUnposted(id).catch((undoError: Error) => {
      console.warn('[hand-back] removing a plan whose card failed did not apply; recovery retries:', undoError.message);
    });
    reviewerIsOwner(error, 'The reviewer must be a person in this pod other than who asked and the agent\'s owner');
    throw error;
  }
  return postedCardResult(await attachPostedCard(id, 'plan', card), 'plan_sent', card);
};

const closeOrphanCard = async (decisionId: string, why: string): Promise<void> => {
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    if (!(await require('./decisionRequestService').closeDecision(decisionId))) {
      console.warn(`[hand-back] a card posted after ${why} was not closed (already settled or under a ruling lock)`);
    }
  } catch (error) {
    console.warn(`[hand-back] closing a card posted after ${why} failed:`, (error as Error).message);
  }
};

/**
 * Store a just-posted card's id on its record. Recovery may have attached the
 * same card first (found by its subject), which counts as attached. If the
 * record is gone or has moved on, the card arrived too late: it is closed so
 * it doesn't sit pending with nothing behind it, and the agent hears
 * stale_state.
 */
const attachPostedCard = async (
  id: string, stage: 'plan' | 'result', card: Record<string, unknown>, attempt?: Date,
): Promise<HandBackRecord> => {
  const decisionId = String(card.decisionId);
  const attached = stage === 'plan'
    ? await repo.attachPlanDecision(id, decisionId, new Date())
    : await repo.attachHandbackDecision(id, decisionId, new Date(), attempt as Date);
  if (attached) return attached;
  const current: HandBackRecord | null = await repo.findById(id);
  const held = stage === 'plan' ? current?.planDecisionId : current?.handbackDecisionId;
  if (current && held === decisionId) return current;
  await closeOrphanCard(decisionId, 'its record moved on');
  return fail('The record changed while its card was posted', 409, 'stale_state');
};

/**
 * What the agent hears once its card is posted and attached. If the record
 * was withdrawn while the card was being posted, the card is closed now (the
 * sweep retries if that fails) and the agent is told the record was withdrawn,
 * with the card it posted: not stale_state, since a card did go up.
 */
const postedCardResult = async (
  record: HandBackRecord, expected: HandBackStatus, card: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  const decisionId = String(card.decisionId);
  const messageId = String(card.messageId);
  if (record.status === 'withdrawn') {
    let cardClosed = false;
    try {
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      cardClosed = (await require('./decisionRequestService').closeDecision(decisionId)) === true;
    } catch (error) {
      console.warn('[hand-back] closing a card posted after a withdraw failed; the sweep retries:', (error as Error).message);
    }
    return {
      handBack: {
        id: record.id, status: 'withdrawn', decisionId, messageId, withdrawnBy: record.withdrawnBy, cardClosed,
        note: cardClosed
          ? 'The record was withdrawn while its card was posted; the card has been closed.'
          : 'The record was withdrawn while its card was posted; the card could not be closed yet and will be closed shortly.',
      },
    };
  }
  return { handBack: { id: record.id, status: expected, decisionId, messageId } };
};

const changedItem = (raw: Record<string, unknown>, index: number) => {
  closedKeys(raw, ['kind', 'ref', 'note'], `changed[${index}]`);
  const kind = text(raw.kind, `changed[${index}].kind`, 20);
  if (!(CHANGED_KINDS as readonly string[]).includes(kind)) {
    fail(`changed[${index}].kind must be one of ${CHANGED_KINDS.join(', ')}`, 400, 'invalid_hand_back');
  }
  const note = text(raw.note, `changed[${index}].note`, CAPS.itemText, { required: false });
  return { kind, ref: text(raw.ref, `changed[${index}].ref`, CAPS.itemText), ...(note ? { note } : {}) };
};
const checkedItem = (raw: Record<string, unknown>, index: number) => {
  closedKeys(raw, ['what', 'how'], `checked[${index}]`);
  return {
    what: text(raw.what, `checked[${index}].what`, CAPS.itemText),
    how: text(raw.how, `checked[${index}].how`, CAPS.itemText),
  };
};
const unverifiedItem = (raw: Record<string, unknown>, index: number) => {
  closedKeys(raw, ['what', 'why'], `unverified[${index}]`);
  const why = text(raw.why, `unverified[${index}].why`, CAPS.itemText, { required: false });
  return { what: text(raw.what, `unverified[${index}].what`, CAPS.itemText), ...(why ? { why } : {}) };
};

const resultSummary = (record: Pick<HandBackRecord, 'changed' | 'checked' | 'unverified'>): string => {
  const lines = ['Changed:'];
  (record.changed || []).forEach((item) => lines.push(`- ${item.kind}: ${item.ref}${item.note ? ` (${item.note})` : ''}`));
  lines.push('', 'Checked:');
  if (!(record.checked || []).length) lines.push('- nothing listed');
  (record.checked || []).forEach((item) => lines.push(`- ${item.what}: ${item.how}`));
  lines.push('', 'Not verified:');
  if (!(record.unverified || []).length) lines.push('- The agent listed nothing as unverified');
  (record.unverified || []).forEach((item) => lines.push(`- ${item.what}${item.why ? `: ${item.why}` : ''}`));
  return lines.join('\n');
};

const decisionsById = async (ids: Array<string | null>): Promise<Map<string, any>> => {
  const wanted = ids.filter((id): id is string => Boolean(id) && OBJECT_ID.test(String(id)));
  if (!wanted.length) return new Map();
  const rows = await DecisionRequest.find({ _id: { $in: wanted } }).lean();
  return new Map(rows.map((row: any) => [String(row._id), row]));
};

const rulingCopy = (decision: any): HandBackRuling | null => {
  const ruling = decision?.ruling;
  if (!ruling?.value || !(VERDICTS as readonly string[]).includes(String(ruling.value))) return null;
  return {
    verdict: ruling.value,
    reason: String(ruling.reason || ''),
    byUserId: String(ruling.byUserId),
    at: new Date(ruling.at || Date.now()).toISOString(),
    ...(ruling.replyDeleted ? { replyDeleted: true } : {}),
  };
};

const enqueueReceived = async (record: HandBackRecord): Promise<void> => {
  if (!record.next) return;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AgentEventService = require('./agentEventService');
  const ruling = record.handbackRuling;
  await AgentEventService.enqueue({
    agentName: record.next.agentName,
    instanceId: record.next.instanceId,
    podId: record.podId,
    type: 'handback.received',
    payload: {
      handBackId: record.id,
      podId: record.podId,
      from: { agentName: record.agentName, instanceId: record.instanceId, agentUserId: record.authorAgentUserId },
      ...(record.taskId ? { taskId: record.taskId } : {}),
      asked: record.asked,
      plan: record.plan,
      changed: record.changed || [],
      checked: record.checked || [],
      unverified: record.unverified || [],
      ...(ruling ? { acceptedBy: { userId: ruling.byUserId, reason: ruling.reason, at: ruling.at } } : {}),
      // A cue in the content, not only the fields (CLAUDE.md: models read the content).
      content: [
        `Hand-back accepted for you to continue (record ${record.id}).`,
        `Asked: ${record.asked?.text || ''}`,
        `Plan: ${record.plan?.text || ''}`,
        resultSummary(record),
        ruling?.reason && !ruling.replyDeleted ? `Accepted by the reviewer because: ${ruling.reason}` : '',
      ].filter(Boolean).join('\n\n'),
    },
  });
};

/**
 * Tell the next agent, then stamp the record (WHERE received_enqueued_at IS
 * NULL). At least once: a failure or crash anywhere before the stamp leaves
 * the record unstamped, and the next sweep delivers again. The sweep first
 * looks for an event already queued, a best-effort check; a failed lookup
 * stamps nothing and is retried. Two overlapping sweeps can both queue it,
 * the accepted direction: a degraded path errs toward a second delivery,
 * never toward an event nobody sees.
 */
const deliverReceived = async (record: HandBackRecord, opts: { checkQueued?: boolean } = {}): Promise<boolean> => {
  if (!record.next || record.receivedEnqueuedAt) return false;
  if (opts.checkQueued) {
    const queued = await AgentEvent.exists({ type: 'handback.received', 'payload.handBackId': record.id });
    if (queued) {
      await repo.markReceivedEnqueued(record.id, new Date());
      return false;
    }
  }
  await enqueueReceived(record);
  await repo.markReceivedEnqueued(record.id, new Date());
  return true;
};

/**
 * The reviewer can edit or delete their reply after the card was read and before
 * its reason was copied to the record. Their change found no copy to follow it
 * then. So compare with the card once the copy is there.
 */
const withLatestReason = async (
  record: HandBackRecord, stage: 'plan' | 'result', decisionId: string, copied: string,
): Promise<HandBackRecord> => {
  try {
    const now = rulingCopy((await decisionsById([decisionId])).get(decisionId));
    if (!now || now.reason === copied) return record;
    await repo.rewriteRuling(record.id, stage, decisionId, now);
    return (await repo.findById(record.id)) || record;
  } catch (error) {
    console.warn('[hand-back] a copied reason could not be compared with its card:', (error as Error).message);
    return record;
  }
};

/**
 * ADR-037 §3: copy a ruled card into its record by compare-and-set. Only the
 * writer that wins moves the record, and only it enqueues `handback.received`,
 * so the event fires once. Safe to call any number of times.
 */
export const applyRuling = async (decision: any): Promise<{ handBack: { id: string; status: HandBackStatus } } | null> => {
  const subject = decision?.subject;
  if (subject?.type !== SUBJECT_TYPE || decision?.status !== 'ruled') return null;
  const ruling = rulingCopy(decision);
  const decisionId = String(decision._id);
  let moved: HandBackRecord | null = null;
  if (ruling && subject.stage === 'plan') {
    moved = await repo.transition({
      id: String(subject.id), from: 'plan_sent', to: ruling.verdict === 'Accept' ? 'plan_accepted' : 'plan_refused',
      set: { plan_ruling: ruling, plan_ruled_at: new Date(ruling.at) },
      where: { plan_decision_id: decisionId }, now: new Date(),
    });
  } else if (ruling && subject.stage === 'result') {
    moved = await repo.transition({
      id: String(subject.id), from: 'handed_back', to: ruling.verdict === 'Accept' ? 'accepted' : 'refused',
      set: { handback_ruling: ruling, ruled_at: new Date(ruling.at) },
      where: { handback_decision_id: decisionId }, now: new Date(),
    });
  }
  if (moved && ruling) moved = await withLatestReason(moved, subject.stage, decisionId, ruling.reason);
  if (moved?.status === 'accepted') {
    try {
      await deliverReceived(moved);
    } catch (error) {
      console.warn('[hand-back] handback.received enqueue failed; the sweep retries:', (error as Error).message);
    }
  }
  if (moved) await resolveOverdue(moved.id, [subject.stage === 'plan' ? 'plan' : 'result']);
  const current = moved || await repo.findById(String(subject.id));
  return current ? { handBack: { id: current.id, status: current.status } } : null;
};

/** The reviewer edited or deleted the reply that gave their reason, so the record's copy of it follows. */
const applyAnswerChange = async (decision: any): Promise<void> => {
  const ruling = rulingCopy(decision);
  if (!ruling) return;
  const { id, stage } = decision.subject;
  const decisionId = String(decision._id);
  // Read first, so a copy made after this read counts as not made yet.
  const record = await repo.findById(String(id));
  await repo.rewriteRuling(String(id), stage, decisionId, ruling);
  const waiting = stage === 'plan'
    ? record?.status === 'plan_sent' && record.planDecisionId === decisionId
    : record?.status === 'handed_back' && record.handbackDecisionId === decisionId;
  // Someone may be copying the old words right now. The sweep comes back for a deleted reply.
  if (waiting) throw new Error('the hand-back has no copy of this answer yet');
};

/** The stage check chooseDecision runs for a `hand_back` card (ADR-037 §2). */
export const checkStage = async (decision: any): Promise<boolean> => {
  const subject = decision?.subject;
  if (subject?.type !== SUBJECT_TYPE) return false;
  const record = await repo.findById(String(subject.id));
  if (!record) return false;
  const decisionId = String(decision._id);
  if (subject.stage === 'plan') return record.status === 'plan_sent' && record.planDecisionId === decisionId;
  if (subject.stage === 'result') return record.status === 'handed_back' && record.handbackDecisionId === decisionId;
  return false;
};

let registered = false;
/** Boot-time registration (server.ts). Idempotent. */
export const registerHandBackSubject = (): void => {
  if (registered) return;
  registerDecisionSubject(SUBJECT_TYPE, { checkStage, onRuled: applyRuling, onAnswerChanged: applyAnswerChange });
  registered = true;
};

/**
 * The attempt key of a result submission: its `handed_back_at`, which every
 * hand-back sets fresh, as an ISO string. A result card carries it on its
 * subject, and every write that attaches a result card or undoes a
 * submission names it, so nothing meant for one attempt lands on the next.
 * A plan needs no key: every plan-send is a new record id.
 */
const attemptKey = (record: Pick<HandBackRecord, 'handedBackAt'>): string | null => (
  record.handedBackAt ? new Date(record.handedBackAt).toISOString() : null
);

/** The newest live card a record posted for a stage (and result attempt), found by its subject. */
const cardBySubject = async (id: string, stage: 'plan' | 'result', attempt?: string | null): Promise<any> => (
  DecisionRequest.findOne({
    'subject.type': SUBJECT_TYPE, 'subject.id': id, 'subject.stage': stage, status: { $in: ['pending', 'ruled'] },
    ...(stage === 'result' ? { 'subject.attempt': attempt } : {}),
  }).sort({ createdAt: -1 }).lean()
);

/** Undo a result submission whose card was never posted: only that attempt, and only while it has no card. */
const undoSubmission = (id: string, attempt: Date) => repo.transition({
  id, from: 'handed_back', to: 'plan_accepted',
  set: {
    changed: null, checked: null, unverified: null, handed_back_at: null,
    // F765: the attempt's snapshot, or its wait for one, goes with it.
    work_snapshot: null, work_snapshot_due_by: null, work_snapshot_grant: null,
    work_snapshot_installation: null, work_snapshot_generation: null, work_snapshot_giver: null,
    work_snapshot_revision: null,
  },
  where: { handback_decision_id: null, handed_back_at: attempt }, now: new Date(),
});

/**
 * F765 (ADR-038 §8): a hand-back waits for a snapshot of its agent's work only
 * when the agent's owner shares work with the pod at the moment it is filed.
 * The wrapper reports after the turn settles, so the hand-back is marked and
 * the agent's next report under the same grant, within the record window,
 * fills it (agentRuntimeObservation). A failed consent read marks nothing, so
 * the hand-back is filed without a snapshot. The wait names the install row
 * and the consent revision it was set under, so a consent change's cleanup
 * that runs late never ends it (rewriteWorkSnapshots).
 */
const workSnapshotDue = async (record: HandBackRecord, now: Date): Promise<Record<string, unknown>> => {
  try {
    const consent = await agentWorkState.workSharingForReport(record.agentName, record.instanceId, record.podId);
    if (!consent) return {};
    return {
      work_snapshot_due_by: new Date(now.getTime() + agentWorkState.WORK_RECORD_TTL_MS),
      work_snapshot_grant: consent.grantId,
      work_snapshot_installation: consent.installationId,
      work_snapshot_revision: consent.revision,
    };
  } catch (error) {
    console.warn('[hand-back] work sharing not read; no snapshot for this hand-back:', (error as Error).message);
    return {};
  }
};

type SnapshotInstall = {
  _id?: unknown; status?: string; installGeneration?: number; agentName?: string; instanceId?: string;
  workSharing?: { mode?: string; setBy?: unknown; grantId?: unknown; setAt?: unknown };
};

/**
 * F765 (ADR-038 §8): where a stored snapshot stands against the install row it
 * was taken under. `gone` can never show again (the row is gone, uninstalled
 * or at a new generation, or sharing is off), so it is deleted. `replaced`
 * was taken under a grant no longer standing; the change that replaced it
 * moves it onto the new grant right after its own write, so only the sweep
 * deletes one, once that change is old enough to have run. `paused` (the row
 * isn't active) may show again. `stands` shows, subject to the reader.
 */
const snapshotStanding = (
  stored: { generation: number | null; grant: string | null }, install: SnapshotInstall | undefined,
): 'gone' | 'replaced' | 'paused' | 'stands' => {
  if (!install || install.status === 'uninstalled'
    || (Number(install.installGeneration) || 0) !== stored.generation) return 'gone';
  if (!agentWorkState.sharesWork(install.workSharing?.mode)) return 'gone';
  if (String(install.workSharing?.grantId ?? '') !== String(stored.grant ?? '')) return 'replaced';
  if (install.status !== 'active') return 'paused';
  return 'stands';
};

const snapshotInstalls = async (stored: Array<{ installationId: string | null }>) => {
  const ids = [...new Set(stored.map((row) => row.installationId).filter((id) => mongoose.isValidObjectId(id)))];
  if (!ids.length) return new Map<string, SnapshotInstall>();
  return new Map<string, SnapshotInstall>(
    (await AgentInstallation.find({ _id: { $in: ids } })
      .select('status installGeneration agentName instanceId workSharing').lean())
      .map((row: any) => [String(row._id), row]),
  );
};

const purgeSnapshot = (stored: Parameters<typeof repo.purgeWorkSnapshot>[0]): void => {
  repo.purgeWorkSnapshot(stored).catch((error: Error) => {
    console.warn('[hand-back] a withdrawn snapshot was not deleted yet; the sweep retries:', error.message);
  });
};

/**
 * F765 (ADR-038 §8): the people's read adds each record's stored snapshot,
 * under the live record's own rule (§4) and never wider: a person, not an
 * agent, who is in `pod.members` of a pod that still carries work (private,
 * not a DM; an admin's view of a pod they aren't in gets none); the install
 * row it was taken under active at the same generation, under the same
 * grant, with sharing on; that row still the one that decides the agent's
 * consent in the pod (its oldest active row, as for the live record); and
 * that consent still standing (its giver in the pod and owning the agent).
 * The pod, the deciding row and the giver's ownership are read again after
 * the first ownership lookups, and every check that uses them runs on those
 * reads, as the live record's does. The mode now decides the shape, so `branch` drops paths. A snapshot
 * that can never show again is deleted here as well as by the sweep. A
 * failed read shows none.
 */
const withWorkSnapshots = async (
  pod: any, viewerUserId: string, records: HandBackRecord[],
): Promise<HandBackRecord[]> => {
  if (!records.length || !agentWorkState.podCarriesWork(pod) || !isListedPodMember(pod, viewerUserId)) return records;
  try {
    const rows = await repo.workSnapshotsFor(String(pod._id), records.map((record) => record.id));
    if (!rows.length) return records;
    // An agent in the pod can read this route with a user token; agents never get work (§4).
    const viewer = await User.findById(viewerUserId).select('isBot').lean() as { isBot?: boolean } | null;
    if (!viewer || viewer.isBot) return records;
    const installs = await snapshotInstalls(rows);
    const memo = new Map<string, Promise<boolean>>();
    const owned: Array<{ row: (typeof rows)[number]; install: SnapshotInstall }> = [];
    for (const row of rows) {
      const install = row.installationId ? installs.get(row.installationId) : undefined;
      const standing = snapshotStanding(row, install);
      if (standing === 'gone') purgeSnapshot(row);
      if (standing !== 'stands') continue;
      // eslint-disable-next-line no-await-in-loop
      if (!await agentWorkState.giverOwnsAgent(install!.agentName, install!.instanceId, install!.workSharing, memo)) continue;
      owned.push({ row, install: install! });
    }
    if (!owned.length) return records;
    // Read again after the lookups above, since any of it can change while
    // they run: the viewer or the giver can leave, the pod can open up, an
    // older install row can become active and decide the agent's consent, and
    // someone else can install the agent (which pauses its consent).
    const podId = String(pod._id);
    const finalMemo = new Map<string, Promise<boolean>>();
    const [podNow, decides, ownedNow] = await Promise.all([
      Pod.findById(podId).select('type publicRead communityListed joinPolicy members').lean(),
      agentWorkState.decidingRows(owned.map(({ install }) => install), [podId]),
      Promise.all(owned.map(({ install }) => (
        agentWorkState.giverOwnsAgent(install.agentName, install.instanceId, install.workSharing, finalMemo)
      ))),
    ]);
    if (!podNow || !agentWorkState.podCarriesWork(podNow) || !isListedPodMember(podNow, viewerUserId)) return records;
    const shown = new Map<string, any>();
    for (const [index, { row, install }] of owned.entries()) {
      if (!ownedNow[index]) continue;
      // The row that decides now must be the one the snapshot was taken
      // under, under the same grant: a consent on a newer duplicate, or on a
      // row an older one has overtaken, shows nothing.
      const deciding = decides.get(agentWorkState.decidingKey(install, podId));
      const consent = deciding?.workSharing;
      if (!deciding || String(deciding._id) !== String(row.installationId)
        || String(consent?.grantId ?? '') !== String(row.grant ?? '')
        || !agentWorkState.consentStands(consent, podNow)) continue;
      const { branch, headSha, observedAt } = row.snapshot || {};
      shown.set(row.id, consent?.mode === 'files' || row.snapshot?.mode === 'branch'
        ? row.snapshot
        : { branch, headSha, mode: 'branch', observedAt });
    }
    return records.map((record) => (shown.has(record.id) ? { ...record, workSnapshot: shown.get(record.id) } : record));
  } catch (error) {
    console.warn('[hand-back] work snapshots not read:', (error as Error).message);
    return records;
  }
};

// A change of grant moves its snapshots right after its own write; one still
// under a replaced grant this long after the change was missed, and goes.
const REPLACED_SNAPSHOT_GRACE_MS = 10 * 60 * 1000;
const SNAPSHOT_SWEEP_BATCH = 200;
let snapshotSweepCursor: string | null = null;

/**
 * F765: the sweep's pass over stored snapshots, a batch per run in id order,
 * so every snapshot is looked at in turn. It deletes the ones that can never
 * show again, which is how an uninstall's snapshots go in a pod nobody reads.
 */
const sweepWorkSnapshots = async (now: Date): Promise<number> => {
  const rows = await repo.listStoredWorkSnapshots(snapshotSweepCursor, SNAPSHOT_SWEEP_BATCH);
  snapshotSweepCursor = rows.length === SNAPSHOT_SWEEP_BATCH ? rows[rows.length - 1].id : null;
  if (!rows.length) return 0;
  const installs = await snapshotInstalls(rows);
  let purged = 0;
  for (const row of rows) {
    const install = row.installationId ? installs.get(row.installationId) : undefined;
    const standing = snapshotStanding(row, install);
    const setAt = new Date(install?.workSharing?.setAt as string).getTime();
    const settled = Number.isFinite(setAt) && now.getTime() - setAt >= REPLACED_SNAPSHOT_GRACE_MS;
    if (standing === 'gone' || (standing === 'replaced' && settled)) {
      // eslint-disable-next-line no-await-in-loop
      await repo.purgeWorkSnapshot(row);
      purged += 1;
    }
  }
  return purged;
};

/**
 * A record waiting on a card whose id it never stored: the card post or the
 * attach failed, and so did its undo. If the card exists (by its subject), it
 * is attached now and becomes rulable; no second card is posted. If no card
 * exists once the grace window has passed, the post failed: the plan record is
 * removed, or the hand-back goes back to plan_accepted so the agent can retry.
 * Both undos are the same conditional writes the poster uses, so neither can
 * undo a concurrent withdraw or a card attached meanwhile. Null when the
 * record is gone.
 */
const recoverUnattached = async (record: HandBackRecord, now: Date): Promise<HandBackRecord | null> => {
  const stage = record.status === 'plan_sent' ? 'plan' : 'result';
  const attempt = stage === 'result' ? attemptKey(record) : null;
  if (stage === 'result' && !attempt) return record;
  const card = await cardBySubject(record.id, stage, attempt);
  if (card) {
    const attached = stage === 'plan'
      ? await repo.attachPlanDecision(record.id, String(card._id), new Date())
      : await repo.attachHandbackDecision(record.id, String(card._id), new Date(), new Date(attempt as string));
    return attached || repo.findById(record.id);
  }
  const waitingSince = stage === 'plan' ? record.createdAt : new Date(attempt as string);
  if (now.getTime() - new Date(waitingSince).getTime() < CARD_POST_GRACE_MS) return record;
  if (stage === 'plan') {
    await repo.deleteUnposted(record.id);
  } else {
    // Only the attempt observed here: a newer submission keeps its fields.
    await undoSubmission(record.id, new Date(attempt as string));
  }
  return repo.findById(record.id);
};

/**
 * Reconcile (ADR-037 §3), on every read and in the sweep: a record still
 * waiting on a card that is already ruled catches up now, and a record that
 * never stored its card's id is recovered (recoverUnattached). Returns the
 * current record, or null when recovery removed it.
 */
export const reconcile = async (
  record: HandBackRecord, cards?: Map<string, any>, now: Date = new Date(),
): Promise<HandBackRecord | null> => {
  let current = record;
  if ((current.status === 'plan_sent' && !current.planDecisionId)
    || (current.status === 'handed_back' && !current.handbackDecisionId)) {
    try {
      const recovered = await recoverUnattached(current, now);
      if (!recovered) return null;
      current = recovered;
    } catch (error) {
      console.warn('[hand-back] recovering a record without its card failed:', (error as Error).message);
      return current;
    }
  }
  let cardId: string | null = null;
  if (current.status === 'plan_sent') cardId = current.planDecisionId;
  else if (current.status === 'handed_back') cardId = current.handbackDecisionId;
  if (!cardId) return current;
  const card = cards?.has(cardId) ? cards.get(cardId) : (await decisionsById([cardId])).get(cardId);
  if (card?.status !== 'ruled') return current;
  try {
    await applyRuling(card);
  } catch (error) {
    console.warn('[hand-back] read-path reconcile failed:', (error as Error).message);
    return current;
  }
  return (await repo.findById(current.id)) || current;
};

const reconcileMany = async (records: HandBackRecord[]): Promise<HandBackRecord[]> => {
  const cards = await decisionsById(records.flatMap((record) => [record.planDecisionId, record.handbackDecisionId]));
  const current = await Promise.all(records.map((record) => reconcile(record, cards)));
  return current.filter((record): record is HandBackRecord => Boolean(record));
};

/** Hand-back (ADR-037 §5). Only the author, and only from plan_accepted. */
export const handBack = async (input: {
  author: Author; authorizedPod: (podId: string) => boolean; id: string; body: Record<string, unknown>;
}): Promise<Record<string, unknown>> => {
  const body = plainObject(input.body || {}, 'body');
  closedKeys(body, ['changed', 'checked', 'unverified'], 'hand-back');
  const changed = list(body.changed, 'changed', { min: 1 }, changedItem);
  if (body.checked === undefined) fail('checked is required (it may be empty)', 400, 'invalid_hand_back');
  const checked = list(body.checked, 'checked', {}, checkedItem);
  if (body.unverified === undefined) fail('unverified is required (it may be empty)', 400, 'invalid_hand_back');
  const unverified = list(body.unverified, 'unverified', {}, unverifiedItem);

  const found = await repo.findById(input.id);
  if (!found || !input.authorizedPod(found.podId)) return fail('Hand-back not found', 404, 'hand_back_not_found');
  if (found.authorAgentUserId !== input.author.agentUserId) {
    fail('Only the agent that sent the plan can hand back', 403, 'not_author');
  }
  const record = await reconcile(found);
  if (!record) return fail('Hand-back not found', 404, 'hand_back_not_found');
  if (record.status !== 'plan_accepted') {
    fail(`This record is ${record.status}; a hand-back needs an accepted plan`, 409, 'stale_state', { status: record.status });
  }
  // F718: a pod being deleted takes no new writes (podWriteFence).
  await refuseIfPodClosed(record.podId);
  const now = new Date();
  const snapshotDue = await workSnapshotDue(record, now);
  // Write-once: the result fields are set by the one transition out of
  // plan_accepted. A second hand-back loses this compare-and-set.
  const moved = await repo.transition({
    id: record.id,
    from: 'plan_accepted',
    to: 'handed_back',
    set: {
      changed, checked, unverified, handed_back_at: now, ...snapshotDue,
    },
    now,
  });
  if (!moved) fail('Someone else changed this record first', 409, 'stale_state');
  const rec = moved as HandBackRecord;
  const attempt = attemptKey(rec) as string;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { requestDecision } = require('./decisionRequestService');
  let card: Record<string, unknown>;
  try {
    card = await requestDecision({
      podId: rec.podId,
      agentUserId: input.author.agentUserId,
      agentName: input.author.agentName,
      instanceId: input.author.instanceId,
      displayName: input.author.displayName,
      installationConfig: input.author.installationConfig || null,
      decisionClass: 'implementation',
      title: bound(`Hand-back for review: ${rec.asked.text.split('\n')[0]}`, 160),
      question: bound(resultSummary(rec), 1000),
      context: bound([`Asked: ${rec.asked.text}`, `Plan: ${rec.plan.text}`].join('\n\n'), 2000),
      options: OPTIONS,
      ...(rec.threadRootId || rec.planDecisionId ? {
        threadRootId: rec.threadRootId || (await decisionsById([rec.planDecisionId])).get(String(rec.planDecisionId))?.messageId,
      } : {}),
      deciderUserIds: [rec.reviewerUserId],
      independentReview: true,
      internal: {
        allowedValues: CARD_VALUES,
        deciderFallback: 'none',
        subject: {
          type: SUBJECT_TYPE, id: rec.id, stage: 'result', attempt,
        },
        metadata: { kind: 'hand-back', handBackId: rec.id, stage: 'result' },
      },
    });
  } catch (error) {
    // No card was posted: put the record back so the agent can retry. If this
    // undo fails too, recovery does it once the grace window has passed.
    await undoSubmission(rec.id, new Date(attempt)).catch((undoError: Error) => {
      console.warn('[hand-back] undoing a hand-back whose card failed did not apply; recovery retries:', undoError.message);
      return null;
    });
    reviewerIsOwner(error, 'Your reviewer is now one of this agent\'s owners, so they can\'t accept its work: '
      + 'withdraw this hand-back and send your plan to another reviewer');
    throw error;
  }
  return postedCardResult(await attachPostedCard(rec.id, 'result', card, new Date(attempt)), 'handed_back', card);
};

/**
 * CAP read: an agent whose token covers the record's pod and who can view
 * that pod (DMService.canViewPod). Both checks run before reconcile, so a
 * refused caller causes no write.
 */
export const getForAgent = async (
  id: string, authorizedPod: (podId: string) => boolean, viewerUserId: string,
): Promise<HandBackRecord> => {
  const record = await repo.findById(id);
  if (!record || !authorizedPod(record.podId)) return fail('Hand-back not found', 404, 'hand_back_not_found');
  const pod = await Pod.findById(record.podId).select('_id type members').lean();
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const DMService = require('./dmService');
  if (!pod || !(await DMService.canViewPod(viewerUserId, pod))) {
    return fail('Hand-back not found', 404, 'hand_back_not_found');
  }
  return (await reconcile(record)) || fail('Hand-back not found', 404, 'hand_back_not_found');
};

/** F687: how far a history read walks `supersedes`, each way, from a record asked for. */
export const CHAIN_MAX_STEPS = 20;
const CHAIN_MAX_RECORDS = 200;

/**
 * F687: the attempts linked to `seed` by `supersedes`, earlier and later,
 * forks included (two redos of one refused attempt). Each round walks both
 * directions from every record the last round found. Every lookup is keyed on
 * `podId`, so a link into another pod is never followed; the walk stops after
 * CHAIN_MAX_STEPS rounds or CHAIN_MAX_RECORDS records, and a record already
 * seen is never walked again (a cycle ends).
 */
const expandChains = async (podId: string, seed: HandBackRecord[]): Promise<HandBackRecord[]> => {
  const byId = new Map(seed.map((record) => [record.id, record]));
  let frontier = seed;
  for (let step = 0; step < CHAIN_MAX_STEPS && frontier.length; step += 1) {
    const budget = CHAIN_MAX_RECORDS - byId.size;
    if (budget <= 0) break;
    const earlier = [...new Set(frontier
      .map((record) => record.supersedes)
      .filter((id): id is string => Boolean(id) && !byId.has(id as string)))];
    const later = frontier.map((record) => record.id);
    // eslint-disable-next-line no-await-in-loop
    const [up, down] = await Promise.all([
      earlier.length ? repo.findByIds(podId, earlier, budget) : [],
      repo.findBySupersedes(podId, later, budget),
    ]) as [HandBackRecord[], HandBackRecord[]];
    const found: HandBackRecord[] = [];
    [...up, ...down].forEach((record) => {
      if (record.podId !== podId || byId.has(record.id)) return;
      byId.set(record.id, record);
      found.push(record);
    });
    frontier = found;
  }
  return [...byId.values()].slice(0, CHAIN_MAX_RECORDS);
};

/**
 * Shell read: a pod member (DMService.canViewPod) lists the pod's records.
 * With `chain`, the records behind `ids` come back with the attempts chained
 * to them (F687). `people` maps each user id to its handle; `names` to the
 * label people read: a person's displayName, an agent's resolved label.
 */
export const listForPod = async (podId: string, viewerUserId: string, ids?: string[], options: { chain?: boolean } = {}): Promise<{
  handBacks: HandBackRecord[]; people: Record<string, string>; names: Record<string, string>;
}> => {
  // The privacy fields are for the work snapshots (F765).
  const pod = await Pod.findById(podId).select('_id type members publicRead communityListed joinPolicy').lean();
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const DMService = require('./dmService');
  if (!pod || !(await DMService.canViewPod(viewerUserId, pod, { opening: true }))) {
    return fail('Pod not found', 404, 'pod_not_found');
  }
  const asked = ids?.length ? await repo.findByIds(podId, ids) : await repo.listForPod(podId);
  const records = await reconcileMany(ids?.length && options.chain ? await expandChains(podId, asked) : asked);
  const users = await usersById(records.flatMap((record) => [
    record.asked?.requesterUserId, record.asked?.requesterAgentUserId, record.reviewerUserId,
    record.ownerInstalledBy, record.ownerUserId, record.authorAgentUserId, record.next?.agentUserId,
    record.planRuling?.byUserId, record.handbackRuling?.byUserId, record.withdrawnBy?.userId,
  ]));
  const people: Record<string, string> = {};
  const names: Record<string, string> = {};
  users.forEach((user, userId) => {
    const handle = String(user.username || '');
    people[userId] = handle;
    names[userId] = user.isBot
      ? resolveAgentDisplayLabel(user, handle)
      : String(user.displayName || handle);
  });
  return { handBacks: await withWorkSnapshots(pod, viewerUserId, records), people, names };
};

/**
 * Withdraw (ADR-037 §3): the author agent, or a person who owns it.
 *
 * A record with an open card takes that card's ruling lock first, the same
 * claim chooseDecision takes, so a withdraw and a ruling never both act. A
 * ruling already holding the lock wins: the withdraw answers
 * ruling_in_progress and can be retried. Holding the lock, the record moves to
 * withdrawn and the card closes on the lock's token; a ruling that arrives
 * meanwhile hears "being ruled", and on retry decision_closed. If the record
 * can't move, the lock is released and the card stays rulable. If the close
 * fails, the lock expires and the sweep re-closes the card.
 */
export const withdraw = async (input: {
  id: string;
  caller: { kind: 'agent'; agentUserId: string; authorizedPod: (podId: string) => boolean }
    | { kind: 'human'; userId: string; username?: string };
  reason?: unknown;
}): Promise<Record<string, unknown>> => {
  const reason = text(input.reason, 'reason', CAPS.itemText, { required: false });
  const found = await repo.findById(input.id);
  const { caller } = input;
  const visible = found && (caller.kind === 'human' || caller.authorizedPod(found.podId));
  if (!found || !visible) return fail('Hand-back not found', 404, 'hand_back_not_found');
  const allowed = caller.kind === 'agent'
    ? caller.agentUserId === found.authorAgentUserId
    : [found.ownerInstalledBy, found.ownerUserId].includes(caller.userId);
  if (!allowed) {
    if (caller.kind === 'human') {
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const DMService = require('./dmService');
      const pod = await Pod.findById(found.podId).select('_id type members').lean();
      if (!pod || !(await DMService.canViewPod(caller.userId, pod))) fail('Hand-back not found', 404, 'hand_back_not_found');
    }
    fail('Only the agent that sent it, or its owner, can withdraw it', 403, 'not_allowed');
  }
  const record = await reconcile(found as HandBackRecord);
  if (!record) return fail('Hand-back not found', 404, 'hand_back_not_found');
  const stale = (status: HandBackStatus): never => fail(
    `This record is ${status} and can't be withdrawn`, 409, 'stale_state', { status },
  );
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const decisions = require('./decisionRequestService');
  const now = new Date();
  const withdrawnBy = caller.kind === 'agent'
    ? { kind: 'agent', userId: caller.agentUserId, ...(reason ? { reason } : {}) }
    : { kind: 'owner', userId: caller.userId, ...(reason ? { reason } : {}) };
  // F735: a person's withdraw closes the card as theirs, so the card says who
  // closed it. An agent withdrawing its own work leaves it withdrawn. The
  // handle is stored with the id (ADR-037), so the card still names them when
  // the read-side name lookup fails. A caller that has it passes it; otherwise
  // it is looked up here, before any ruling lock is taken, so a slow read never
  // outlives the lock. A failed lookup stores the id alone.
  const closerHandle = caller.kind === 'human'
    ? caller.username || await usernameOf(caller.userId).catch(() => '')
    : '';

  /**
   * One try: lock the open card the record shows (if any), then move the
   * record only if it still shows that same card, NULL included. A card
   * attached after the read makes the update miss, so a withdraw never
   * commits without the lock of a card a reviewer could be ruling. Null when
   * the update missed.
   */
  const tryWithdraw = async (current: HandBackRecord): Promise<HandBackRecord | null> => {
    const from = current.status;
    if (!(repo.OPEN_STATUSES as string[]).includes(from)) stale(from);
    let openCard: string | null = null;
    let cardLink: Record<string, string | null> = {};
    if (from === 'plan_sent') {
      openCard = current.planDecisionId;
      cardLink = { plan_decision_id: openCard };
    } else if (from === 'handed_back') {
      openCard = current.handbackDecisionId;
      cardLink = { handback_decision_id: openCard };
    }
    let lockToken: string | null = null;
    if (openCard) {
      const claim = await decisions.claimRulingLock(openCard);
      if (claim.token) {
        lockToken = claim.token;
      } else if (claim.state === 'ruled') {
        // Ruled since the reconcile above: copy it in and report where it stands.
        const after = await reconcile(current);
        stale(after?.status || from);
      } else if (claim.state === 'locked') {
        fail('A reviewer is answering this right now; try again in a moment', 409, 'ruling_in_progress');
      }
      // closed or missing: there is no card left to close.
    }
    const release = async () => {
      if (!openCard || !lockToken) return;
      await decisions.releaseRulingLock(openCard, lockToken).catch((error: Error) => {
        console.warn('[hand-back] releasing the ruling lock after a failed withdraw failed; it expires:', error.message);
      });
    };
    let moved: HandBackRecord | null;
    try {
      moved = await repo.transition({
        id: current.id, from, to: 'withdrawn', set: { withdrawn_by: withdrawnBy, withdrawn_at: now }, where: cardLink, now,
      });
    } catch (error) {
      await release();
      throw error;
    }
    if (!moved) {
      await release();
      return null;
    }
    if (openCard && lockToken) {
      try {
        await decisions.closeDecision(openCard, {
          lockToken,
          ...(caller.kind === 'human'
            ? { closedBy: { userId: caller.userId, ...(closerHandle ? { username: closerHandle } : {}) } }
            : {}),
        });
      } catch (error) {
        console.warn('[hand-back] closing the withdrawn card failed; the sweep retries:', (error as Error).message);
      }
    }
    await resolveOverdue(moved.id, ['plan', 'result']);
    return moved;
  };

  if (!(await tryWithdraw(record))) {
    // The record changed between the read and the update (most often a card
    // attached): read it once more and go back through the lock.
    const fresh = await repo.findById(record.id);
    const again = fresh ? await reconcile(fresh) : null;
    if (!again) return fail('Hand-back not found', 404, 'hand_back_not_found');
    if (!(await tryWithdraw(again))) fail('Someone else changed this record first', 409, 'stale_state');
  }
  return { handBack: { id: record.id, status: 'withdrawn' } };
};

/**
 * The scheduler sweep (ADR-037 §3): catch up records whose card is ruled,
 * recover records that never stored their card's id, close a still-pending
 * card whose record was withdrawn, and close cards no record waits on.
 */
// Pending hand-back cards the orphan pass reads per sweep, and where the next
// pass resumes, so cards still waiting on a reviewer never crowd out the rest.
const ORPHAN_BATCH = 50;
let orphanCursor: string | null = null;

/** Whether a record is still waiting on this exact card (its stage, and its result attempt). */
const waitsFor = (record: HandBackRecord | null, card: any): boolean => {
  if (!record) return false;
  const cardId = String(card._id);
  if (card.subject?.stage === 'plan') {
    return record.status === 'plan_sent' && (record.planDecisionId === cardId || !record.planDecisionId);
  }
  if (card.subject?.stage === 'result') {
    return record.status === 'handed_back' && (record.handbackDecisionId === cardId
      || (!record.handbackDecisionId && attemptKey(record) === card.subject?.attempt));
  }
  return true;
};

/**
 * Close pending hand-back cards nothing waits on: a card that landed after
 * its record was removed or moved on, whose poster's close failed. The
 * record-driven passes can't reach it, since no record points at it. Only
 * cards older than the card-post grace window, a batch per sweep.
 */
const closeOrphanCards = async (now: Date, closeDecision: (id: string) => Promise<boolean>): Promise<number> => {
  const cards = await DecisionRequest.find({
    'subject.type': SUBJECT_TYPE,
    status: 'pending',
    createdAt: { $lt: new Date(now.getTime() - CARD_POST_GRACE_MS) },
    ...(orphanCursor ? { _id: { $gt: orphanCursor } } : {}),
  }).sort({ _id: 1 }).limit(ORPHAN_BATCH).lean();
  orphanCursor = cards.length === ORPHAN_BATCH ? String(cards[cards.length - 1]._id) : null;
  let closedCount = 0;
  for (const card of cards) {
    try {
      const record: HandBackRecord | null = await repo.findById(String(card.subject?.id));
      if (!waitsFor(record, card) && await closeDecision(String(card._id))) closedCount += 1;
    } catch (error) {
      console.warn('[hand-back] closing an orphaned card failed; the next sweep retries:', (error as Error).message);
    }
  }
  return closedCount;
};

export const overdueHours = (): number => {
  const raw = String(process.env.HAND_BACK_OVERDUE_HOURS ?? '').trim();
  const hours = raw ? Number(raw) : NaN;
  if (!Number.isFinite(hours)) return OVERDUE_DEFAULT_HOURS;
  return Math.min(OVERDUE_MAX_HOURS, Math.max(OVERDUE_MIN_HOURS, hours));
};

const overdueSourceId = (recordId: string, stage: OverdueStage) => `${recordId}:${stage}`;

const resolveOverdue = async (recordId: string, stages: OverdueStage[]): Promise<void> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { resolve: resolveAttention } = require('./attentionItemService');
  await Promise.all(stages.map((stage) => resolveAttention('hand_back', overdueSourceId(recordId, stage))));
};

/**
 * Tell the requester and the reviewer that one record's stage has waited past
 * the overdue time, then stamp the stage. The rows go first: they are upserts
 * keyed on recipient and source, and only a first insert emails, so a crash
 * before the stamp, or a second sweep racing this one, re-writes the same rows
 * and emails nobody twice. True when this call stamped the stage.
 */
const tellOverdue = async (listed: HandBackRecord, stage: OverdueStage, now: Date): Promise<boolean> => {
  // Read it again: a ruling or withdraw since the list means nobody is told.
  const record: HandBackRecord | null = await repo.findById(listed.id);
  if (!record || record.status !== OVERDUE_WAITS_IN[stage]) return false;
  // A result undone and handed back again since the list is a new attempt,
  // timed from its own hand-back: this pass must not tell or stamp it.
  if (stage === 'result' && record.handedBackAt?.getTime() !== listed.handedBackAt?.getTime()) return false;
  // A stage whose card isn't attached has nothing to rule on yet. Recovery
  // attaches the card or undoes the submission, and only an unattached result
  // can be undone, so an attempt this pass tells is never replaced.
  const cardId = stage === 'plan' ? record.planDecisionId : record.handbackDecisionId;
  if (!cardId) return false;
  const since = stage === 'plan' ? record.createdAt : record.handedBackAt;
  if (!since) return false;
  const pod = await Pod.findById(record.podId).select('_id members').lean();
  const users = await usersById([record.asked?.requesterUserId, record.reviewerUserId, record.authorAgentUserId]);
  const told = [...new Set([record.asked?.requesterUserId, record.reviewerUserId])]
    .filter((id): id is string => Boolean(id))
    .filter((id) => pod && users.get(id) && !users.get(id).isBot && isListedPodMember(pod, id));
  if (told.length) {
    const card = (await decisionsById([cardId])).get(cardId) || null;
    const bot = users.get(record.authorAgentUserId);
    const agent = bot ? resolveAgentDisplayLabel(bot, String(bot.username || record.agentName)) : record.agentName;
    const reviewer = users.get(record.reviewerUserId);
    const reviewerLabel = String(reviewer?.displayName || reviewer?.username || '');
    const askedText = String(record.asked?.text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { recordHandBackOverdue } = require('./attentionItemService');
    for (const userId of told) {
      const notice = composeHandBackOverdueNotice({
        stage, toReviewer: userId === record.reviewerUserId, agent, reviewerLabel, askedText, since, now,
      });
      // eslint-disable-next-line no-await-in-loop
      await recordHandBackOverdue({
        podId: record.podId,
        sourceId: overdueSourceId(record.id, stage),
        recipientUserId: userId,
        title: notice.title,
        detail: notice.detail,
        i18n: notice.i18n,
        actorName: agent,
        actorUserId: record.authorAgentUserId,
        messageId: card?.messageId ? String(card.messageId) : undefined,
        threadRootId: card ? String(card.threadRootId || card.messageId || '') : undefined,
        sourceCreatedAt: since,
      });
    }
  }
  // Who was told is who holds a row, not who could be told now: a person told
  // by an earlier attempt whose stamp failed may have left the pod since.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AttentionItem = require('../models/AttentionItem');
  const rows = await AttentionItem.find({ 'source.type': 'hand_back', 'source.id': overdueSourceId(record.id, stage) })
    .select('recipientUserId').lean();
  const holders = [...new Set<string>([...told, ...rows.map((row: any) => String(row.recipientUserId))])];
  const stamped = await repo.stampOverdue(record.id, stage, holders, now, stage === 'result' ? since : null);
  // Another sweep stamped first, perhaps before this one wrote its rows: add
  // this pass's holders to its list, keeping its time.
  if (!stamped) await repo.addOverdueTold(record.id, stage, holders);
  return stamped;
};

/**
 * Overdue rows left open for a record that moved on: a ruling or withdraw
 * whose own resolve failed, or ran before this sweep wrote the rows. Cards
 * never close on their own, so open rows for cards still waiting pile up: a
 * cursor walks them a batch per sweep, so every row is looked at in turn.
 */
let staleOverdueCursor: string | null = null;
const closeStaleOverdue = async (): Promise<void> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AttentionItem = require('../models/AttentionItem');
  const rows = await AttentionItem.find({
    kind: 'blocked', status: 'open', 'source.type': 'hand_back',
    ...(staleOverdueCursor ? { _id: { $gt: staleOverdueCursor } } : {}),
  }).select('_id source.id').sort({ _id: 1 }).limit(STALE_OVERDUE_BATCH).lean();
  staleOverdueCursor = rows.length === STALE_OVERDUE_BATCH ? String(rows[rows.length - 1]._id) : null;
  const stages = new Map<string, OverdueStage>();
  rows.forEach((row: any) => {
    const [recordId, stage] = String(row.source?.id || '').split(':') as [string, OverdueStage];
    if (recordId && OVERDUE_WAITS_IN[stage]) stages.set(`${recordId}:${stage}`, stage);
  });
  if (!stages.size) return;
  const records: HandBackRecord[] = await repo.findAnyByIds([...stages.keys()].map((key) => key.split(':')[0]));
  const statusOf = new Map(records.map((record) => [record.id, record.status]));
  for (const [key, stage] of stages) {
    const recordId = key.split(':')[0];
    if (statusOf.get(recordId) === OVERDUE_WAITS_IN[stage]) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      await resolveOverdue(recordId, [stage]);
    } catch (error) {
      console.warn('[hand-back] closing a stale overdue row failed; the next sweep retries:', (error as Error).message);
    }
  }
};

const sweepOverdue = async (now: Date): Promise<number> => {
  const startedBefore = new Date(now.getTime() - overdueHours() * 60 * 60 * 1000);
  const startedAfter = new Date(startedBefore.getTime() - OVERDUE_LOOKBACK_MS);
  let stamped = 0;
  for (const stage of ['plan', 'result'] as OverdueStage[]) {
    // eslint-disable-next-line no-await-in-loop
    const waiting: HandBackRecord[] = await repo.listOverdue(stage, startedBefore, startedAfter);
    for (const record of waiting) {
      try {
        // eslint-disable-next-line no-await-in-loop
        if (await tellOverdue(record, stage, now)) stamped += 1;
      } catch (error) {
        console.warn('[hand-back] overdue notice failed; the next sweep retries:', (error as Error).message);
      }
    }
  }
  try {
    await closeStaleOverdue();
  } catch (error) {
    console.warn('[hand-back] stale overdue pass failed:', (error as Error).message);
  }
  return stamped;
};

export const sweepHandBacks = async (now: Date = new Date()): Promise<{
  applied: number; closed: number; delivered: number; orphansClosed: number; overdue: number;
}> => {
  if (!repo.isAvailable()) return {
    applied: 0, closed: 0, delivered: 0, orphansClosed: 0, overdue: 0,
  };
  const records: HandBackRecord[] = await repo.listForReconcile(new Date(now.getTime() - WITHDRAWN_RECHECK_MS));
  const cards = await decisionsById(records.flatMap((record) => [record.planDecisionId, record.handbackDecisionId]));
  let applied = 0;
  let closed = 0;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { closeDecision } = require('./decisionRequestService');
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { resolve: resolveAttention } = require('./attentionItemService');
  for (const record of records) {
    try {
      if (record.status === 'withdrawn') {
        for (const cardId of [record.planDecisionId, record.handbackDecisionId]) {
          const status = cardId ? cards.get(cardId)?.status : null;
          if (status === 'pending' && await closeDecision(cardId)) closed += 1;
          // closeDecision commits the close before it resolves the card's
          // attention rows, and that resolve swallows its own failure: retry
          // it for a closed card, so a withdrawn card leaves nobody's queue.
          if (status === 'closed') await resolveAttention('decision_request', cardId);
        }
      } else {
        const after = await reconcile(record, cards, now);
        if (after?.status !== record.status || after?.planDecisionId !== record.planDecisionId
          || after?.handbackDecisionId !== record.handbackDecisionId) applied += 1;
      }
    } catch (error) {
      console.warn('[hand-back] sweep step failed:', (error as Error).message);
    }
  }
  let orphansClosed = 0;
  try {
    orphansClosed = await closeOrphanCards(now, closeDecision);
  } catch (error) {
    console.warn('[hand-back] orphan pass failed:', (error as Error).message);
  }
  let delivered = 0;
  const unannounced: HandBackRecord[] = await repo.listReceivedPending(new Date(now.getTime() - RECEIVED_GRACE_MS));
  for (const record of unannounced) {
    try {
      if (await deliverReceived(record, { checkQueued: true })) delivered += 1;
    } catch (error) {
      console.warn('[hand-back] handback.received retry failed:', (error as Error).message);
    }
  }
  try {
    await sweepWorkSnapshots(now);
  } catch (error) {
    console.warn('[hand-back] work snapshot pass failed:', (error as Error).message);
  }
  let overdue = 0;
  try {
    overdue = await sweepOverdue(now);
  } catch (error) {
    console.warn('[hand-back] overdue pass failed:', (error as Error).message);
  }
  return {
    applied, closed, delivered, orphansClosed, overdue,
  };
};

export default {
  sendPlan, handBack, getForAgent, listForPod, withdraw, applyRuling, checkStage, reconcile, sweepHandBacks,
  overdueHours, registerHandBackSubject, HandBackError, SUBJECT_TYPE, CAPS,
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = {
  sendPlan, handBack, getForAgent, listForPod, withdraw, applyRuling, checkStage, reconcile, sweepHandBacks,
  overdueHours, registerHandBackSubject, HandBackError, SUBJECT_TYPE, CAPS,
};

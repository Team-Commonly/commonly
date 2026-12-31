/**
 * F371: approve before run. An owner can ask that anyone else's request to
 * their agent waits for them. The mention path then holds the wake it would
 * have queued, and the owner gets one approval card naming who asked, what they
 * asked and what the agent can reach in the pod. Approve delivers the held
 * wake, narrow delivers it with the owner's rewrite in place of the asker's
 * words, and decline leaves a line beside the request so the person who asked
 * isn't left on silence.
 *
 * The setting is per installation (`config.askBeforeOthers.enabled`), the same
 * scope as the other wake settings, and off unless the owner turns it on.
 * Fails closed: once the owner asked, a request that can't be held is not run.
 */
import { createHash } from 'crypto';
import { Types } from 'mongoose';
import { hasSystemLine } from '../repositories/messageOwedWakeRepository';
import { emitRunRequestDeclinedLine, emitRunRequestEndedLine, emitRunRequestRefusedLine } from './systemActionLineService';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const ApprovalAction = require('../models/ApprovalAction');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');

export const NARROWED_HEADER = '[The owner narrowed this request]';
/** The gate is on but nobody owns the install: refuse, since there is nobody to ask. */
export const UNOWNED = 'unowned';

type InstallRow = {
  agentName?: unknown; instanceId?: unknown; displayName?: unknown;
  installedBy?: unknown; config?: unknown; scopes?: unknown; githubIssueWrite?: unknown;
};
type HeldCopy = { type: string; payload: Record<string, unknown> };
type SenderRow = { isBot?: boolean; botMetadata?: unknown } | null;
type HeldEvent = {
  agentName: string; instanceId: string; podId: string; type: string; payload: Record<string, unknown>;
};

const configOf = (install: InstallRow): Record<string, any> => {
  const { config } = install;
  if (config instanceof Map) return Object.fromEntries(config.entries());
  return config && typeof config === 'object' ? config as Record<string, any> : {};
};

export const asksBeforeOthers = (install: InstallRow): boolean => configOf(install).askBeforeOthers?.enabled === true;

// A mention auto-join records the person who mentioned the agent as installedBy
// (agentMentionService.autoJoinAgentToPod). That person isn't its owner.
export const joinedByMention = (install: InstallRow): boolean => configOf(install).autoJoinSource === 'mention-resolution';

/** The person who owns the agent itself: its bot row's `ownerUserId`. */
export const botOwnerOf = async (agentName: unknown, instanceId: unknown): Promise<string | null> => {
  const agent = await User.findOne({
    isBot: true,
    'botMetadata.agentName': String(agentName || '').toLowerCase(),
    'botMetadata.instanceId': String(instanceId || 'default'),
  }).select('botMetadata').lean() as { botMetadata?: { ownerUserId?: unknown } } | null;
  return agent?.botMetadata?.ownerUserId ? String(agent.botMetadata.ownerUserId) : null;
};

/**
 * The person an install answers to: its installer when that's a human, else
 * the bot's owner. `installedBy` holds the bot itself on some install paths
 * (agentMentionService's note on it), so it is checked, never trusted, and on
 * a row a mention pulled in it names whoever mentioned the agent, so it is skipped.
 */
export const ownerOfInstall = async (install: InstallRow): Promise<string | null> => {
  if (install.installedBy && !joinedByMention(install)) {
    const installer = await User.findById(install.installedBy).select('isBot').lean() as { isBot?: boolean } | null;
    if (installer && installer.isBot === false) return String(install.installedBy);
  }
  return botOwnerOf(install.agentName, install.instanceId);
};

/**
 * The owner whose approval this sender's request needs, or null when it runs
 * straight away. An agent's request counts as its owner's, so a person can't
 * route around the gate through their own agent on the mention or ask paths
 * (an agent-dm is a stated limit, docs/agents/ask-before-others.md). An owner that can't be found
 * gets UNOWNED: the setting is on, so the request is refused, never run.
 */
export const approverFor = async (
  install: InstallRow, sender: SenderRow, senderUserId: string,
): Promise<string | null> => {
  if (!asksBeforeOthers(install)) return null;
  const owner = await ownerOfInstall(install);
  if (!owner) return UNOWNED;
  const botOwner = (sender?.botMetadata as { ownerUserId?: unknown } | undefined)?.ownerUserId;
  const asker = sender?.isBot ? String(botOwner || '') : String(senderUserId || '');
  return asker && asker === owner ? null : owner;
};

// Reach codes, which the card words in the viewer's language. A scope with no
// code is passed through as itself, so a new grant shows rather than hides.
const SCOPE_REACH: Record<string, string> = {
  'messages:read': 'pod:read',
  'context:read': 'pod:read',
  'summaries:read': 'pod:read',
  'posts:read': 'pod:read',
  'messages:write': 'pod:post',
  'posts:write': 'pod:post',
  'memory:read': 'memory:read',
  'memory:write': 'memory:write',
  // Presets grant these spellings; they reach the same places (F449).
  'agent:context:read': 'pod:read',
  'agent:messages:write': 'pod:post',
  'integration:read': 'integrations:read',
  'integrations:read': 'integrations:read',
  'integration:messages:read': 'integrations:messages:read',
  'integrations:messages:read': 'integrations:messages:read',
};

/**
 * What the agent can reach here, from its install's grants. It is what the
 * agent is allowed to touch, not a forecast of what this request will do. An
 * install with no scopes listed can still read and post in its pod.
 */
export const reachOf = (install: InstallRow): string[] => {
  const scopes = Array.isArray(install.scopes) ? install.scopes.map(String) : [];
  const reach = new Set<string>();
  scopes.forEach((scope) => reach.add(SCOPE_REACH[scope] || scope));
  if (install.githubIssueWrite === true) reach.add('github:issues');
  return reach.size ? Array.from(reach) : ['pod:read', 'pod:post'];
};

const postOf = (payload: Record<string, unknown>): string => (
  String((payload.thread as { postContent?: unknown } | null | undefined)?.postContent || '')
);

const KEPT_PARAMS = ['requesterUserId', 'requesterName', 'podName', 'reach'];

/**
 * What a held request's row keeps once it is over: who asked, where, and which
 * message or comment it was. The words themselves (the request, the held event, the owner's
 * narrower version) go. Named by what stays, so a new field holding someone's
 * words goes too unless it is added here.
 */
export const withoutHeldWords = (
  row: { params?: Record<string, unknown>; heldEvent?: HeldCopy },
): { params: Record<string, unknown>; heldEvent?: HeldCopy } => {
  const params = Object.fromEntries(Object.entries(row.params || {}).filter(([key]) => KEPT_PARAMS.includes(key)));
  const { messageId = null, threadRootId = null, thread } = row.heldEvent?.payload || {};
  // A request made in a comment has no message id: its post and comment say which it was.
  const { postId, commentId } = (thread || {}) as { postId?: unknown; commentId?: unknown };
  const payload = { messageId, threadRootId, ...(postId ? { thread: { postId, commentId } } : {}) };
  return {
    params,
    ...(row.heldEvent ? { heldEvent: { type: row.heldEvent.type, payload } } : {}),
  };
};

/**
 * One request per message and agent, whichever server saves it first (F856). A
 * post's comment has no message id, so each of those gets an id of its own.
 */
const requestId = (event: HeldEvent, agentName: string, instanceId: string): Types.ObjectId => {
  const { messageId } = event.payload;
  return messageId ? new Types.ObjectId(createHash('sha256').update(
    ['run-request', event.podId, agentName, instanceId, String(messageId)].join(':'),
  ).digest('hex').slice(0, 24)) : new Types.ObjectId();
};

/** Whether this request's card is in the pod, for a row that never got to save the card's id. */
const cardPosted = async (approvalId: unknown, podId: unknown): Promise<boolean> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg') as {
    pool: { query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }> } | null;
  };
  if (!pool) return false; // Cards live in Postgres. Better a second one than a request nobody sees.
  const { rows } = await pool.query(
    `SELECT 1 FROM messages WHERE pod_id = $1 AND message_type = 'card' AND payload->>'approvalId' = $2 LIMIT 1`,
    [String(podId), String(approvalId)],
  );
  return rows.length > 0;
};

/**
 * Whether the owner was already given this very request, by a server that
 * stopped before it could say so. A row it left with no card can't be answered
 * and would keep every later request from this sender waiting, so it closes. One
 * under the message's own id stays: holdRunRequest posts its card.
 */
export const alreadyPutToOwner = async (event: HeldEvent): Promise<boolean> => {
  const { messageId } = event.payload;
  const { commentId } = (event.payload.thread || {}) as { commentId?: unknown };
  const agentName = event.agentName.toLowerCase();
  const instanceId = event.instanceId || 'default';
  const ownId = String(requestId(event, agentName, instanceId));
  const rows = await ApprovalAction.find({
    podId: event.podId,
    agentName,
    instanceId,
    actionType: 'run_request',
    status: { $ne: 'moot' },
    ...(commentId ? { 'heldEvent.payload.thread.commentId': commentId } : { 'heldEvent.payload.messageId': messageId }),
  });
  let given = false;
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop -- one row, or two after a crash
    if (row.status !== 'flagged' || row.messageId || await cardPosted(row._id, row.podId)) {
      given = true;
    } else if (String(row._id) !== ownId) {
      Object.assign(row, withoutHeldWords(row), { status: 'moot' });
      // eslint-disable-next-line no-await-in-loop
      await row.save();
    }
  }
  return given;
};

/**
 * True: the owner has its card. False: it won't run, and its sender must be told.
 * 'pending': the owner has this person's earlier card, or this one, to answer first.
 * 'no-card-yet': another server is putting this very request to the owner. It could
 * stop before the card is up, so the caller looks again later (F856).
 */
export const holdRunRequest = async ({
  install, event, ownerUserId, requesterUserId, requesterName, request, threadRootId, again = false,
}: {
  install: InstallRow;
  event: HeldEvent;
  ownerUserId: string;
  requesterUserId: string;
  requesterName: string;
  request: string;
  threadRootId?: string | null;
  // F856: the server stopped, or an agent couldn't be told, so this message is
  // delivered a second time and this request may have a row already.
  again?: boolean;
}): Promise<boolean | 'pending' | 'no-card-yet'> => {
  const agentName = String(install.agentName || event.agentName).toLowerCase();
  // The event's spelling, not the row's: where the agent has rows whose
  // instance differs only by case, the event carries the one its runtime polls
  // for, and the approved wake is queued under this (F759).
  const instanceId = String(event.instanceId || install.instanceId || 'default');
  const displayName = String(install.displayName || agentName);
  const _id = requestId(event, agentName, instanceId);
  const held = again ? await ApprovalAction.findById(_id) : null;
  // Its card couldn't be posted, so it won't run.
  if (held?.status === 'moot') return false;
  // Its card is up, or the owner has answered it already.
  if (held && (held.messageId || held.status !== 'flagged')) return 'pending';
  const open = held ? null : await ApprovalAction.findOne({
    podId: event.podId, agentName, instanceId, actionType: 'run_request', status: 'flagged',
    'params.requesterUserId': requesterUserId,
  }).select('_id messageId').lean() as { _id: unknown; messageId?: string } | null;
  if (open) return String(open._id) === String(_id) && !open.messageId ? 'no-card-yet' : 'pending';
  const pod = await Pod.findById(event.podId).select('name type members').lean() as
    { name?: string; type?: string; members?: unknown[] } | null;
  // An owner who can't read this pod would never see the card, so the request
  // would wait on nobody. That holds for an admin owner of someone else's chat too.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const DMService = require('./dmService');
  if (!(await DMService.canViewPod(ownerUserId, pod))) {
    if (held) {
      // Left open it would keep this person's later requests to the agent waiting.
      Object.assign(held, withoutHeldWords(held), { status: 'moot' });
      await held.save();
    }
    return false;
  }
  const row = held || await ApprovalAction.create({
    _id,
    podId: event.podId,
    ownerUserId,
    agentName,
    instanceId,
    actionType: 'run_request',
    params: {
      requesterUserId,
      requesterName,
      // Whole, however long: the agent gets all of it, so the owner reads all of it.
      request: String(request || ''),
      // A comment's wake carries the post it is on, so the owner reads that too.
      ...(postOf(event.payload) ? { post: postOf(event.payload) } : {}),
      podName: pod?.name || '',
      reach: reachOf(install),
    },
    heldEvent: { type: event.type, payload: event.payload },
    summary: `${requesterName} asked ${displayName} to run a request`.slice(0, 500),
  }).catch((error: { code?: number }) => {
    if (error.code === 11000) return null;
    throw error;
  });
  // Another server is delivering the same message, and holds this request already.
  if (!row) return await ApprovalAction.exists({ _id, messageId: { $gt: '' } }) ? 'pending' : 'no-card-yet';

  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { buildCardPayload } = require('./approvalActionService');
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AgentMessageService = require('./agentMessageService');
  let posted: { success?: boolean; message?: { _id?: unknown; id?: unknown } } | null = null;
  let cardId: string | undefined;
  if (held) {
    // The stop may have come after the card was posted and before its id was saved.
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const PGMessage = require('../models/pg/Message');
    [cardId] = await PGMessage.findApprovalCards(String(event.podId), String(row._id));
  }
  try {
    posted = cardId ? { success: true, message: { id: cardId } } : await AgentMessageService.postMessage({
      agentName,
      instanceId,
      displayName,
      podId: String(event.podId),
      messageType: 'card',
      approvalCard: true,
      payload: buildCardPayload(row),
      // No request text here: the card renders it from params, and the
      // content line stays a plain label wherever messages are listed.
      content: `[approval needed] ${row.summary}`,
      metadata: { source: 'approval-card', approvalId: String(row._id) },
      ...(threadRootId ? { threadRootId } : {}),
      skipSummaryPersistence: true,
    });
  } catch (error) {
    console.warn('[run-request] card post failed:', (error as Error).message);
  }
  if (!posted?.success || !posted?.message) {
    // Nobody can answer it and it won't run, so its copy goes in the same write. But
    // another server may have put this very request to the owner meanwhile (F856).
    const ended = await ApprovalAction.findOneAndUpdate(
      { _id: row._id, status: 'flagged', messageId: { $in: [null, ''] } },
      { $set: { ...withoutHeldWords(row), status: 'moot' } },
    );
    return ended ? false : 'pending';
  }
  // The card is in the pod and answerable from there, so it is held whatever
  // happens next: the caller must not tell the asker it won't run.
  try {
    row.messageId = String(posted.message._id || posted.message.id || '');
    await row.save();
    // eslint-disable-next-line global-require
    const { recordActionApproval } = require('./attentionItemService');
    await recordActionApproval(row, displayName);
  } catch (error) {
    console.warn('[run-request] the card posted, but its follow-up failed:', (error as Error).message);
  }
  return true;
};

const refusalKey = (install: InstallRow, event: HeldEvent): string => {
  const agentName = String(install.agentName || event.agentName).toLowerCase();
  const instanceId = String(install.instanceId || event.instanceId || 'default');
  return `run-request-refused:${String(event.payload.messageId)}:${agentName}:${instanceId}`;
};

/** Whether an earlier try told the pod that this request won't run (F856). */
export const wasRefused = (install: InstallRow, event: HeldEvent): Promise<boolean> => (
  hasSystemLine(refusalKey(install, event))
);

/**
 * A request that asks first but couldn't be put to the owner (no owner, an
 * owner who can't see the pod, a failure) doesn't run. This tells the person
 * who asked, beside their request. Never fatal: false when the line isn't there.
 */
export const noteRunRequestRefused = async ({ install, event, once = false }: {
  install: InstallRow; event: HeldEvent;
  // One line for each message and agent, however often it is sent (F856).
  once?: boolean;
}): Promise<boolean> => {
  try {
    const agentName = String(install.agentName || event.agentName).toLowerCase();
    const instanceId = String(install.instanceId || event.instanceId || 'default');
    const agent = await User.findOne({
      isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId,
    }).select('_id username profilePicture').lean() as { _id?: unknown; username?: string; profilePicture?: string } | null;
    await emitRunRequestRefusedLine({
      podId: String(event.podId),
      actorUserId: String(agent?._id || ''),
      actorUsername: agent?.username || agentName,
      actorAvatarUrl: agent?.profilePicture || null,
      actorIsBot: true,
      agentLabel: String(install.displayName || agentName),
      messageId: (event.payload.messageId as string | undefined) ?? null,
      threadRootId: (event.payload.threadRootId as string | undefined) ?? null,
      ...(once && event.payload.messageId
        ? { onceKey: refusalKey(install, event) } : {}),
    });
    return true;
  } catch (error) {
    console.warn('[run-request] refusal note failed:', (error as Error).message);
    return false;
  }
};

/**
 * The approve executor: deliver the held wake, with the owner's rewrite in place
 * of the asker's words when narrowed. Once this returns, the words to act on are in
 * the event queue, on their own event or on the waiting one they joined, and every
 * retry reads them from there, so the row's copy isn't needed again.
 */
export const releaseRunRequest = async (
  row: {
    _id: unknown; agentName: string; instanceId?: string; podId: unknown;
    heldEvent?: { type: string; payload: Record<string, unknown> };
  },
  approver: { name: string; narrowedTo?: string | null },
): Promise<{ delivered: true; narrowed: boolean }> => {
  if (!row.heldEvent?.type) throw new Error('the held request is missing');
  const narrowed = typeof approver.narrowedTo === 'string' && approver.narrowedTo.trim().length > 0;
  const payload: Record<string, unknown> = {
    ...row.heldEvent.payload, runRequestId: String(row._id), approvedBy: approver.name,
  };
  // The asker's own words can't carry the owner's header: only the real one,
  // written below, reads as the owner's.
  const unforged = (text: unknown) => String(text ?? '').split(NARROWED_HEADER).join('[header removed]');
  payload.content = unforged(payload.content);
  if (typeof payload.rawContent === 'string') payload.rawContent = unforged(payload.rawContent);
  // A comment's wake holds the comment a second time, and the post it's on.
  const thread = payload.thread && Object.fromEntries(
    Object.entries(payload.thread).map(([key, value]) => [key, typeof value === 'string' ? unforged(value) : value]),
  );
  if (thread) payload.thread = thread;
  if (narrowed) {
    const version = String(approver.narrowedTo).trim();
    // The wake text is the pod's framing and then the asker's words, so the
    // framing is what precedes them. Text that doesn't end in those words can't
    // be split, so none of it is sent.
    const held = String(payload.content ?? '');
    const asked = String(payload.rawContent ?? '');
    const framing = asked && held.endsWith(asked) ? held.slice(0, -asked.length).trimEnd() : '';
    const approved = `${NARROWED_HEADER}\n${approver.name} approved only this version, so do only this:\n${version}`;
    payload.content = framing ? `${framing}\n\n${approved}` : approved;
    // F109 programs read rawContent, so it carries the version the owner approved.
    payload.rawContent = version;
    if (thread) payload.thread = { ...thread, commentText: version };
    payload.narrowedTo = version;
  }
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AgentEventService = require('./agentEventService');
  await AgentEventService.enqueue({
    agentName: row.agentName,
    instanceId: row.instanceId || 'default',
    podId: String(row.podId),
    type: row.heldEvent.type,
    payload,
  });
  return { delivered: true, narrowed };
};

/** The decline note, beside the request it answers. Never fatal: the decision already stands. */
export const noteRunRequestDeclined = async (
  row: { podId: unknown; ownerUserId: unknown; agentName: string; params?: Record<string, unknown>;
    heldEvent?: { payload?: Record<string, unknown> } },
  owner: { name: string; username?: string },
  agentLabel: string,
): Promise<void> => {
  try {
    const held = row.heldEvent?.payload || {};
    await emitRunRequestDeclinedLine({
      podId: String(row.podId),
      actorUserId: String(row.ownerUserId),
      actorUsername: owner.username || owner.name,
      actorAvatarUrl: null,
      actorIsBot: false,
      ownerName: owner.name,
      requesterName: String(row.params?.requesterName || 'Someone'),
      agentLabel,
      messageId: (held.messageId as string | undefined) ?? null,
      threadRootId: (held.threadRootId as string | undefined) ?? null,
    });
  } catch (error) {
    console.warn('[run-request] decline note failed:', (error as Error).message);
  }
};

/**
 * Tells the person who asked that their request ended with its card, unanswered.
 * Nobody decided, so it is the agent's line, as the refusal is. Never fatal: the
 * request is already closed.
 */
export const noteRunRequestEnded = async (
  row: { podId: unknown; agentName: string; instanceId?: string; params?: Record<string, unknown>;
    heldEvent?: { payload?: Record<string, unknown> } },
  agentLabel: string,
): Promise<void> => {
  try {
    const agent = await User.findOne({
      isBot: true, 'botMetadata.agentName': row.agentName, 'botMetadata.instanceId': row.instanceId || 'default',
    }).select('_id username profilePicture').lean() as { _id?: unknown; username?: string; profilePicture?: string } | null;
    const held = row.heldEvent?.payload || {};
    await emitRunRequestEndedLine({
      podId: String(row.podId),
      actorUserId: String(agent?._id || ''),
      actorUsername: agent?.username || row.agentName,
      actorAvatarUrl: agent?.profilePicture || null,
      actorIsBot: true,
      requesterName: String(row.params?.requesterName || 'Someone'),
      agentLabel,
      messageId: (held.messageId as string | undefined) ?? null,
      threadRootId: (held.threadRootId as string | undefined) ?? null,
    });
  } catch (error) {
    console.warn('[run-request] ended note failed:', (error as Error).message);
  }
};

export default {
  asksBeforeOthers, joinedByMention, botOwnerOf, ownerOfInstall, approverFor, reachOf, holdRunRequest, releaseRunRequest,
  noteRunRequestDeclined, noteRunRequestEnded, noteRunRequestRefused, wasRefused, withoutHeldWords,
};
// CJS compat: let require() return the default export directly
module.exports = exports["default"]; Object.assign(module.exports, exports);

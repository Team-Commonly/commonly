import { requirePodMember } from '../services/podMembershipService';
import { onTaskClosed } from '../services/roomGrantService';
import {
  dependencyName, quotedTitle, rowKey, shownName, stuckDependencies, unfinishedDependencies,
  type UnfinishedDependency, type WaitingRow,
} from '../services/taskDependencyService';
import { deliveriesHeldForClaim, TASK_CLAIM_LEASE_MS } from '../services/taskClaimRenewalService';
import {
  CLAIM_NUMBER_FIELDS, CLAIM_NUMBER_INVALID, COPY_HEADER,
  claimNumberConditions, copiesAfterClaim, copyOf, isClaimNumber, nextClaim,
} from '../services/taskClaimNumber';
import type { ClaimNumberAsk, ClaimNumberRow, ClaimRefusalCode } from '../services/taskClaimNumber';
import type { TaskBefore } from '../services/taskWriteService';
import type { ITask } from '../models/Task';
import {
  AUTHORSHIP_CHANGE_FIELDS, authorshipOnChange, authorshipOnCreate, replacedWords, wordsRemoved,
} from '../services/taskAuthorship';
import type { SeenTask } from '../services/taskAuthorship';
import {
  LIST_ROW_WORDS, REPLACED_WORDS_KEPT, removableParts, withReplacedWords,
} from '../services/replacedTaskWords';
import type { StoredWords, WordsReader } from '../services/replacedTaskWords';
import { compareTaskPriority, isTaskPriority } from '../utils/taskPriority';
import { LIST_RECENT_UPDATES, LIST_ROW_HISTORY, trimTaskHistory } from '../utils/taskRowHistory';
import { createHash } from 'crypto';
import type { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { cloudflareIpRateLimitKeyGenerator } from '../middleware/ipRateLimit';
// eslint-disable-next-line global-require
const express = require('express');
// eslint-disable-next-line global-require
const mongoose = require('mongoose');
// eslint-disable-next-line global-require
const auth = require('../middleware/dualAuth');
const { resolveDualAuthCredential } = auth;
// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const Task = require('../models/Task');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const AgentSendFreshness = require('../services/agentSendFreshness');
// eslint-disable-next-line global-require
const AgentIdentityService = require('../services/agentIdentityService');
// eslint-disable-next-line global-require
const DMService = require('../services/dmService');
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const { emitTaskUpdated } = require('../services/taskEventService');
// eslint-disable-next-line global-require
const { agentSeat, heldAnswer } = require('../services/heldWakeService') as typeof import('../services/heldWakeService');
// eslint-disable-next-line global-require
const { emitSystemActionLine } = require('../services/systemActionLineService');
// eslint-disable-next-line global-require
const { resolveAgentDisplayLabel } = require('../services/agentIdentityService');
// eslint-disable-next-line global-require
const { recordTaskAttention, resolveTaskAttention } = require('../services/attentionItemService');
// eslint-disable-next-line global-require
const { parseAssignee, toSingleLineTitle } = require('../utils/taskFieldNormalization');
// eslint-disable-next-line global-require
const { isListedPodMember } = require('../utils/isPodMember');
// eslint-disable-next-line global-require
const { boardNameOf, canonicalAssignee, isAssignedTo } = require('../services/taskAssigneeService');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { isOwner, resolveAgentOwners } = require('../services/agentOwnerService');
// eslint-disable-next-line global-require
const { isRecordEnabled, isRecordReader, requestActor } = require('../services/recordService');
// eslint-disable-next-line global-require
const { recordTaskTransition } = require('../services/taskRecordService');
// eslint-disable-next-line global-require
const { refuseIfPodClosed, PodClosedError } = require('../services/podWriteFence');
// F846: every write to a task goes through this file.
const {
  saveTask, updateTaskWithRevision, updateTaskWithRevisionSnapshot, createTask, nextTaskId, oweWake,
} = require('../services/taskWriteService');
// Board change -> pod agents. Not part of `emitTaskUpdated`, which is a best-effort
// socket emit: this one is saved with the change and sent in the background. It
// never throws or rejects, so a failed wake can't turn a saved change into a 500.
const { sendNow } = require('../services/taskOwedWakes') as typeof import('../services/taskOwedWakes');

/**
 * Who made this board change, for the agent fan-out.
 *
 * `isAgent` prices the wake against the cascade cap, so it is derived from the
 * auth shape rather than guessed: `agentRuntimeAuth` sets `req.agentUser` and
 * never `req.user`. Returned explicitly as `false` for humans because
 * `notifyPodAgents` treats *undefined* as "assume agent" — the safe default
 * there, and not one to trip over by accident here.
 */
// An agent is calling on any of its tokens: a cm_agent_ runtime token sets
// req.agentUser, and a bot on a cm_ user token rides the human branch of auth,
// which names it as req.botCaller (F501). Either way it is held to the agent
// rules on the board: the lease, the freshness hold, and an agent's wake.
type BotAccount = { username?: string; botMetadata?: { agentName?: string; instanceId?: string } };
const callerBot = (req: any): BotAccount | null => {
  if (req.agentUser?._id) return req.agentUser;
  if (req.user?.isBot) return req.user;
  return req.botCaller || null;
};

const actorOf = (req: any) => {
  const bot = callerBot(req);
  const isAgent = bot !== null;
  // Identity, not just a user id. The self-skip downstream keys on
  // (agentName, instanceId) because `installedBy` means the agent on a
  // self-install and the HUMAN on a human-install — supplying only userId let a
  // human-installed agent fail to match its own install and wake itself.
  // Both agent tokens carry the same metadata: agentRuntimeAuth sets
  // `req.agentUser`, and a cm_ user token names the bot as `req.botCaller`.
  // Named as its token, its install and its events name it (agentSeat): the
  // account's own fields can leave the name or the instance out. An instance
  // keeps the case it is stored in, which some reads still compare.
  const seat = bot && agentSeat({ isBot: true, username: bot.username, botMetadata: bot.botMetadata });
  const stored = bot?.botMetadata?.instanceId;
  const instanceId = stored && stored.toLowerCase() === seat?.instanceId ? stored : seat?.instanceId;
  return {
    userId: req.userId || req.user?._id || req.user?.id || req.agentUser?._id,
    isAgent,
    agentName: seat?.agentName,
    instanceId: isAgent ? (instanceId || 'default') : undefined,
  };
};

/** What an agent reads when its change woke nobody yet because of the wake limit. A person's change is never held. */
const heldFrom = async (req: any, wakes: Promise<unknown> | undefined) => (actorOf(req).isAgent ? heldAnswer(wakes) : {});

interface AuthReq {
  userId?: string;
  // `username` is here because the sweep writes it into `lapsedFrom` first
  // (provenance resolves claimant-first: holder.label = username ||
  // (!isObjectId ? claimedBy : null) || assignee || claimedBy), so the restore
  // path must be able to match on it.
  user?: { id?: string; _id?: unknown; isBot?: boolean; username?: string; profilePicture?: string; botMetadata?: { displayName?: string; instanceId?: string; agentName?: string } };
  // Same reason as `user.username` above: `agentRuntimeAuth` puts the bot's
  // User row here, and its username is what the sweep writes into
  // `lapsedFrom` for an agent holder.
  agentUser?: { _id?: unknown; username?: string; profilePicture?: string; isBot?: boolean; botMetadata?: { displayName?: string; instanceId?: string; agentName?: string } };
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
  header?: (name: string) => string | undefined;
  // A bot holding a cm_ user token rides the human branch (middleware/auth.ts).
  botCaller?: { username?: unknown; botMetadata?: unknown };
  // Set by requireTaskWriter for an outside assignee (F127): always a seat.
  outsideAssigneeCaller?: boolean;
}
interface Res {
  status: (n: number) => Res;
  json: (d: unknown) => void;
}

const router: ReturnType<typeof express.Router> = express.Router();

// F718: a pod being deleted takes no new task writes (services/podWriteFence.ts).
// A refused write answers with the fence's own status and code.
const podClosedReply = (res: Res, err: unknown): boolean => {
  if (!(err instanceof PodClosedError)) return false;
  const closed = err as { status: number; message: string; code: string };
  res.status(closed.status).json({ error: closed.message, code: closed.code });
  return true;
};

// The authorship entries for a change and the words it replaces
// (services/taskAuthorship.ts), read against the row as it is now. A write that
// lands in between can't make the record name the wrong person: it then no longer
// matches the stored text. `history` puts those words beside the update that
// replaced them, under its id.
const recordAuthorship = async (
  req: AuthReq, podId: string, taskId: string, changes: Record<string, unknown>, seen?: SeenTask,
): Promise<{
  authorship: Record<string, unknown>;
  history: (update: Record<string, unknown>) => Record<string, Record<string, unknown>>;
  current: Record<string, any> | null;
}> => {
  const { userId, isAgent } = actorOf(req);
  const writer = { isPerson: !isAgent, seen };
  const current = await Task.findOne({ podId: mongoose.Types.ObjectId.createFromHexString(podId), taskId })
    .select(AUTHORSHIP_CHANGE_FIELDS).lean() as Record<string, any> | null;
  const words = current ? replacedWords(current, changes, userId, writer) : undefined;
  return {
    authorship: current ? authorshipOnChange(current, changes, userId, writer) : {},
    history: (update) => {
      const updateId = new mongoose.Types.ObjectId();
      return {
        updates: { _id: updateId, ...update },
        ...(words && { replacedWords: { $each: [{ updateId, ...words }], $slice: -REPLACED_WORDS_KEPT } }),
      };
    },
    current,
  };
};

// What a person's form showed when they opened the task (services/taskAuthorship.ts).
// Anything but text, or null for an empty field, counts as not having been seen.
const seenTask = (body: unknown): SeenTask | undefined => {
  if (!body || typeof body !== 'object') return undefined;
  const said = body as Record<string, unknown>;
  return Object.fromEntries((['title', 'notes', 'dep', 'status'] as const)
    .filter((field) => typeof said[field] === 'string' || (said[field] === null && field !== 'status'))
    .map((field) => [field, said[field]])) as SeenTask;
};

const taskWriteRateLimitKey = (req: Request): string => {
  const authHeader = resolveDualAuthCredential(req).token;
  if (authHeader) {
    return `tok:${createHash('sha256').update(authHeader).digest('hex').slice(0, 16)}`;
  }
  return cloudflareIpRateLimitKeyGenerator(req as never);
};

// Create and claim were limited; complete, updates and patch were not, though
// all five write to Mongo behind the same auth. CodeQL surfaced only the one
// this PR happened to touch (`js/missing-rate-limiting` on the complete
// handler) — fixing that line alone would have left two siblings open for the
// next diff to rediscover. Same key function as the others, so a caller's
// budget is per-token rather than per-IP.
const taskWriteRateLimit = (max: number) => rateLimit({
  windowMs: 60_000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: taskWriteRateLimitKey,
  handler: (_req: Request, res: Response) => res.status(429).json({
    error: `rate limit exceeded: ${max} task writes per 60s`,
  }),
});
const taskReadIpRateLimit = rateLimit({
  windowMs: 60_000,
  max: 3000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: cloudflareIpRateLimitKeyGenerator,
});

async function resolveAuthor(req: AuthReq): Promise<string> {
  const agentInstance = req.user?.isBot ? (req.user.botMetadata?.instanceId || req.user.botMetadata?.agentName) : null;
  if (agentInstance) return agentInstance;
  const userId = req.userId || req.user?._id || req.user?.id || req.agentUser?._id;
  if (userId) {
    const u = await User.findById(userId).select('username').lean() as { username?: string } | null;
    if (u?.username) return u.username;
  }
  return 'unknown';
}

// The caller's board name, or undefined for a person (F45). A `cm_agent_`
// token arrives with req.agentUser.botMetadata. An agent on a plain `cm_` user
// token takes the human path, whose req.user carries neither isBot nor
// botMetadata, so its own row is read.
async function callerBoardName(req: AuthReq, userId: unknown): Promise<string | undefined> {
  const meta = req.agentUser?.botMetadata;
  if (meta?.agentName) return boardNameOf(meta);
  if (!userId || !mongoose.isValidObjectId(String(userId))) return undefined;
  const row = await User.findById(userId).select('isBot botMetadata').lean() as
    { isBot?: boolean; botMetadata?: { agentName?: string; instanceId?: string } } | null;
  return row?.isBot && row.botMetadata?.agentName ? boardNameOf(row.botMetadata) : undefined;
}

// The names an assignee can call this agent by. A person has none.
async function seatOf(userId: unknown): Promise<{ agentName?: string; instanceId?: string; username?: string }> {
  if (!userId || !mongoose.isValidObjectId(String(userId))) return {};
  const row = await User.findById(userId).select('username isBot botMetadata').lean() as
    { username?: string; isBot?: boolean; botMetadata?: { agentName?: string; instanceId?: string } } | null;
  if (!row?.isBot) return {};
  return { agentName: row.botMetadata?.agentName, instanceId: row.botMetadata?.instanceId, username: row.username };
}

function resolveAgentInstanceId(req: AuthReq): string | null {
  if (!req.user?.isBot) return null;
  return req.user.botMetadata?.instanceId || req.user.botMetadata?.agentName || null;
}

// F127: the rows handed to the calling agent from pods it is not in. Task
// fields and the pod's id and name only: no notes, no updates, no messages.
const OUTSIDE_ROW_FIELDS = 'podId taskId title status priority claimedBy claimExpiresAt createdAt updatedAt outsideAssignee';
router.get('/assigned-to-me', taskReadIpRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const actor = actorOf(req);
    if (!actor.isAgent || !actor.userId) return res.status(403).json({ error: 'Only an agent has outside rows' });
    const rows = await Task.find({ 'outsideAssignee.userId': String(actor.userId), status: { $ne: 'done' } })
      .select(OUTSIDE_ROW_FIELDS).sort({ updatedAt: -1 }).limit(100).lean() as Array<Record<string, any>>;
    const pods = await Pod.find({ _id: { $in: rows.map((row) => row.podId) } }).select('_id name').lean() as Array<{ _id: unknown; name?: string }>;
    const podName = new Map(pods.map((pod) => [String(pod._id), pod.name || '']));
    return res.json({
      tasks: rows.map((row) => ({
        taskId: row.taskId,
        title: row.title,
        status: row.status,
        priority: row.priority,
        claimedByMe: row.claimedBy === String(actor.userId),
        claimExpiresAt: row.claimExpiresAt || null,
        assignedBy: row.outsideAssignee?.grantedByName || null,
        assignedAt: row.outsideAssignee?.grantedAt || null,
        pod: { id: String(row.podId), name: podName.get(String(row.podId)) || '' },
      })),
    });
  } catch (err) {
    console.error('GET /tasks/assigned-to-me error:', err);
    return res.status(500).json({ error: 'Failed to list assigned rows' });
  }
});

// F848: the numbers this running copy of the agent won, for its tools to find
// again when they start. Only the calling agent's own claims, and only by the id
// the copy sent when it claimed, so another copy never learns the number of a claim
// that it lost. A number whose claim is over is included: a tool that kept quiet
// about it would write without one. `over` says that nobody holds a claim now: 'own'
// if nobody had the task after this copy, and 'later' if somebody did, or a person has
// it. What is there then may be their work, and this copy mustn't change it.
router.get('/claim-numbers', taskReadIpRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const actor = actorOf(req);
    if (!actor.isAgent || !actor.userId) return res.status(403).json({ error: 'Only an agent has claim numbers' });
    const copy = copyOf(req.header?.(COPY_HEADER));
    if (!copy) return res.status(400).json({ error: `Say which copy is asking in the ${COPY_HEADER} header` });
    const mine = { copy, by: String(actor.userId) };
    // The second condition is the one that lets the query use its partial index.
    const rows = await Task.find({ claimCopies: { $elemMatch: mine }, 'claimCopies.copy': { $eq: copy, $type: 'string' } })
      .select(`podId taskId status lastHolderUserId ${CLAIM_NUMBER_FIELDS}`).sort({ updatedAt: -1 }).limit(200)
      .lean() as unknown as Array<{ podId: unknown; taskId: string; status: string; lastHolderUserId?: string | null } & ClaimNumberRow>;
    return res.json({
      claims: rows.map((row) => {
        const claimNumber = row.claimCopies?.find((entry) => entry.copy === mine.copy && entry.by === mine.by)?.number;
        // A person who starts the task has it without a claim, so the number stays as it was.
        const isLast = row.claimNumber === claimNumber && row.lastHolderUserId === mine.by;
        const isOver = row.claimEnded || (row.status === 'blocked' && !isLast);
        const over = isLast && row.status !== 'claimed' ? 'own' : 'later';
        return {
          podId: String(row.podId), taskId: row.taskId, claimNumber, ...(isOver ? { over } : {}),
        };
      }),
    });
  } catch (err) {
    console.error('GET /tasks/claim-numbers error:', err);
    return res.status(500).json({ error: 'Failed to find the claim numbers' });
  }
});

const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9@/_-]{0,79}$/;
const INSTANCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

// F127: only a person who is a write-member of the pod grants a row, and only
// to an agent that person installed or already shares a pod with (the §3.7
// co-pod rule), so nobody can put task text in front of an agent whose owner
// never met them. Granting a different agent, or clearing, releases a claim
// the previous grantee holds, so the row is free at once, not at lease end.
// A grant also ends the claim of an agent in the pod, if that had run out (F848).
const setOutsideAssignee = async (req: AuthReq, res: Res, next: { agentName: string; instanceId: string } | null) => {
  const { podId, taskId } = req.params || {};
  const userId = req.userId || req.user?._id || req.agentUser?._id;
  const callerRow = userId && mongoose.isValidObjectId(String(userId))
    ? await User.findById(userId).select('isBot').lean() as { isBot?: boolean } | null
    : null;
  if (actorOf(req).isAgent || !callerRow || callerRow.isBot) {
    return res.status(403).json({ error: 'Only a person can hand a row to an agent outside the pod', code: 'outside_assignee_person_only' });
  }
  const access = await requirePodMember(podId || '', userId, { write: true });
  if (access.error) return res.status(access.status || 500).json({ error: access.error });
  const podObjectId = mongoose.Types.ObjectId.createFromHexString(podId || '');
  let grant: Record<string, unknown> | null = null;
  if (next) {
    const agentType = AgentIdentityService.resolveAgentType(next.agentName);
    const agentUser = await User.findOne({
      username: AgentIdentityService.buildAgentUsername(agentType, next.instanceId), isBot: true,
    }).select('_id botMetadata').lean() as {
      _id: unknown; botMetadata?: { ownerUserId?: unknown; agentName?: string; instanceId?: string };
    } | null;
    // The username is not one-to-one (foo-bar/default and foo/bar both build
    // foo-bar), so the row found must carry the identity that was asked for.
    const storedType = agentUser?.botMetadata?.agentName
      ? AgentIdentityService.resolveAgentType(agentUser.botMetadata.agentName) : null;
    if (!agentUser || storedType !== agentType
      || (agentUser.botMetadata?.instanceId || 'default') !== next.instanceId) {
      return res.status(404).json({ error: 'Agent not found' });
    }
    const agentUserId = String(agentUser._id);
    const members = ((access.pod as { members?: unknown[] })?.members || []).map(String);
    if (members.includes(agentUserId)) {
      return res.status(400).json({ error: 'That agent is already in this pod; assign the row to it instead' });
    }
    const installed = String(agentUser.botMetadata?.ownerUserId || '') === String(userId)
      || Boolean(await AgentInstallation.exists({
        agentName: { $in: AgentIdentityService.identityNames(next.agentName) },
        instanceId: next.instanceId,
        installedBy: userId,
        status: { $ne: 'uninstalled' },
      }));
    if (!installed && !(await DMService.sharePod(userId, agentUserId))) {
      return res.status(403).json({
        error: 'You can hand a row only to an agent you installed or already share a pod with', code: 'outside_assignee_not_known',
      });
    }
    grant = {
      userId: agentUserId,
      agentName: agentType,
      instanceId: next.instanceId,
      grantedBy: String(userId),
      grantedByName: await resolveAuthor(req),
      grantedAt: new Date(),
    };
  }
  const current = await Task.findOne({ podId: podObjectId, taskId }).select('outsideAssignee').lean() as
    { outsideAssignee?: { userId?: string } | null } | null;
  if (!current) return res.status(404).json({ error: 'Task not found' });
  const previous = current.outsideAssignee?.userId || null;
  if (!grant && !previous) return res.status(404).json({ error: 'This row has no outside assignee' });
  const author = await resolveAuthor(req);
  const text = grant
    ? `${author} handed this row to ${grant.agentName}${grant.instanceId === 'default' ? '' : ` (${grant.instanceId})`}, an agent outside this pod`
    : `${author} took this row back from the agent outside this pod`;
  let released = false;
  const change = await updateTaskWithRevisionSnapshot(
    { podId: podObjectId, taskId, 'outsideAssignee.userId': previous ?? { $exists: false } },
    async (row: TaskBefore, at: Date) => {
      const handover = await handOnClaim(podId || '', row, (holder) => {
        if (holder && holder === grant?.userId) return false;
        // The old grantee can no longer write here, so its claim ends.
        if (holder && holder === previous) return true;
        // An agent in the pod goes on with a claim that is still running. One that ran out
        // ends, or that agent's next note would undo the handover.
        return Boolean(grant) && (row.status === 'pending' || deriveLeaseState(row, at) === 'lapsed');
      });
      released = handover.released;
      const by = { author, authorId: String(userId), createdAt: at };
      const lines = [{ text, ...by }];
      if (released) {
        const whose = row.claimedBy === previous ? 'the outside agent' : await claimantLabel(String(row.claimedBy));
        lines.push({ text: `${author} released ${whose}'s claim`, ...by });
      }
      return { $set: { outsideAssignee: grant, ...handover.set }, $push: { updates: { $each: lines } } };
    },
  );
  const task = change?.task;
  if (!task) return res.status(409).json({ error: 'Task changed concurrently; retry' });
  if (released) {
    recordTaskTransition({ podId, task, from: 'claimed', to: 'pending', at: change.at, actor: requestActor(req) });
  }
  emitTaskUpdated(podId, task, 'updated');
  return res.json({ task: await writeRow(req, access, task) });
};

router.put('/:podId/:taskId/outside-assignee', taskWriteRateLimit(30), auth, async (req: AuthReq, res: Res) => {
  try {
    const { agentName, instanceId = 'default' } = (req.body || {}) as { agentName?: unknown; instanceId?: unknown };
    if (typeof agentName !== 'string' || typeof instanceId !== 'string') {
      return res.status(400).json({ error: 'agentName and instanceId must be strings' });
    }
    const name = agentName.trim().toLowerCase();
    const instance = instanceId.trim() || 'default';
    if (!AGENT_NAME_PATTERN.test(name) || !INSTANCE_ID_PATTERN.test(instance)) {
      return res.status(400).json({ error: 'agentName or instanceId has characters an agent name cannot have' });
    }
    return await setOutsideAssignee(req, res, { agentName: name, instanceId: instance });
  } catch (err) {
    if (podClosedReply(res, err)) return undefined;
    console.error('PUT /tasks/outside-assignee error:', err);
    return res.status(500).json({ error: 'Failed to hand the row on' });
  }
});

router.delete('/:podId/:taskId/outside-assignee', taskWriteRateLimit(30), auth, async (req: AuthReq, res: Res) => {
  try {
    return await setOutsideAssignee(req, res, null);
  } catch (err) {
    if (podClosedReply(res, err)) return undefined;
    console.error('DELETE /tasks/outside-assignee error:', err);
    return res.status(500).json({ error: 'Failed to take the row back' });
  }
});

/**
 * F762: `?fields=title,status` on either read returns those columns and no
 * history, for a reader that needs a title or a count, not the board. A name
 * outside this list is a 400 that lists them, so a typo never reads as an
 * empty column. Without the parameter a read returns the whole row, as before.
 */
const ROW_FIELDS = [
  'taskId', 'taskNum', 'title', 'status', 'priority', 'assignee', 'claimedBy', 'sourceRef', 'createdAt', 'updatedAt',
  // F781: when a task was finished, to order it among the other work moments.
  'completedAt',
] as const;
type RowField = typeof ROW_FIELDS[number];
const isRowField = (name: string): name is RowField => (ROW_FIELDS as readonly string[]).includes(name);

// Same convention as the list's other filters: a value that isn't a string
// (a repeated or bracketed parameter) is dropped, which reads the whole row.
const parseRowFields = (raw: unknown): { fields: RowField[] | null; error?: string } => {
  if (typeof raw !== 'string' || !raw.trim()) return { fields: null };
  const names = [...new Set(raw.split(',').map((name) => name.trim()).filter(Boolean))];
  // `?fields=,` names nothing, so it reads the whole row like `?fields=`.
  if (names.length === 0) return { fields: null };
  const unknown = names.filter((name) => !isRowField(name));
  if (unknown.length) {
    return {
      fields: null,
      error: `Unknown task field: ${unknown.join(', ')}. Ask for any of: ${ROW_FIELDS.join(', ')}`,
    };
  }
  return { fields: names.filter(isRowField) };
};

const pickRowFields = (row: Record<string, unknown>, fields: RowField[]): Record<string, unknown> => (
  Object.fromEntries(fields.filter((field) => row[field] !== undefined).map((field) => [field, row[field]]))
);

type ReadAccess = { pod?: unknown; outside?: unknown } | null | undefined;
type PodRow = { createdBy?: unknown; publicRead?: boolean; communityListed?: boolean } | undefined;

// Why a waiting task didn't start, for this reader: whose agent it is by name,
// and whether it is theirs. Nobody gets an agent owner's id, and a pod strangers
// can read never names the owner, even when it was opened after the line was written.
const ownerOnlyView = (row: Record<string, unknown>, pod: PodRow, userId: unknown): Record<string, unknown> => {
  const said = row.ownerOnlyAgent as ITask['ownerOnlyAgent'];
  if (!said?.name) return { ownerOnlyAgent: undefined };
  const open = pod?.publicRead === true || pod?.communityListed === true;
  return {
    ownerOnlyAgent: { name: said.name, ownerName: open ? null : said.ownerName ?? null, isYou: said.ownerUserId === String(userId) },
  };
};

// A person who may see the words an edit replaced, or null for an agent
// (services/replacedTaskWords.ts).
const wordsReader = (req: AuthReq, access: ReadAccess): WordsReader | null => {
  if (isSeatCaller(req)) return null;
  const userId = String(actorOf(req).userId || '');
  // Someone outside the pod can read some boards: a site admin, or a person who
  // knows a member of an agents' direct message. The old words aren't theirs to read.
  if (!isListedPodMember(access?.pod, userId)) return null;
  const createdBy = (access?.pod as PodRow)?.createdBy;
  return { userId, ownsPod: Boolean(userId && createdBy) && String(createdBy) === userId };
};

// A write answers with the row the way the list shows it: the newest updates
// and updateCount. An outside assignee is the exception. It can't read the
// row any other way (no board, no one-row read), so the write's answer is its
// copy of the notes and the history, and it gets the whole row
// (docs/agents/outside-assignee.md).
const writeRow = async (req: AuthReq, access: ReadAccess, task: any): Promise<unknown> => {
  const whole = (typeof task?.toObject === 'function' ? task.toObject() : task) as Record<string, any>;
  if (access?.outside) return { ...whole, ownerOnlyAgent: undefined, authorship: undefined, replacedWords: undefined };
  const reader = wordsReader(req, access);
  // The write has landed by now, so a failed read here must not answer that it hasn't.
  const kept = reader && await Task.findById(whole._id).select('replacedWords ownerOnlyAgent.ownerUserId').lean()
    .catch((error: Error) => { console.warn('[tasks] old words unreadable:', error.message); return null; }) as {
      replacedWords?: StoredWords[]; ownerOnlyAgent?: { ownerUserId?: string };
    } | null;
  const said = whole.ownerOnlyAgent && { ...whole.ownerOnlyAgent, ownerUserId: kept?.ownerOnlyAgent?.ownerUserId };
  const row = {
    ...trimTaskHistory(whole) as Record<string, any>,
    ...ownerOnlyView({ ownerOnlyAgent: said }, access?.pod as PodRow, actorOf(req).userId),
  };
  return reader ? withReplacedWords(row, kept?.replacedWords, reader) : row;
};

router.get('/:podId', taskReadIpRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId } = req.params || {};
    const userId = req.userId || req.user?._id || req.agentUser?._id;
    // Coerced at the boundary rather than destructured. Express's extended
    // query parser turns `?assignee[$ne]=x` into an OBJECT and `?status=a&status=b`
    // into an ARRAY, and both used to flow straight into the Mongo query below:
    // the first as an operator injection, the second as a silent switch from
    // String.includes to Array.includes, where `status.includes(',')` stops
    // meaning what it reads as. Anything that is not a string is dropped.
    const assignee = typeof req.query?.assignee === 'string' ? req.query.assignee : undefined;
    const status = typeof req.query?.status === 'string' ? req.query.status : undefined;
    // Deliberately absent from the MCP tool schema, and NOT an oversight to
    // close. Agents discover work via status=pending; this filter is rescue/ops
    // infrastructure. Exposing it teaches every seat to poll the whole board on
    // a timer — the surface is the guard, because a tool description isn't one.
    const claimable = req.query?.claimable === 'true';
    const { fields, error: fieldsError } = parseRowFields(req.query?.fields);
    if (fieldsError) return res.status(400).json({ error: fieldsError });
    const access = await requirePodMember(podId || '', userId);
    if (access.error) return res.status(access.status || 500).json({ error: access.error });
    const query: Record<string, unknown> = { podId: mongoose.Types.ObjectId.createFromHexString(podId || '') };
    // Read the filter the way the writers store it, so a seat that assigned a
    // row by an agent's handle finds it again by that handle. The spelling as
    // typed still matches a row stored before the writers canonicalized.
    if (assignee) {
      const stored = await canonicalAssignee(podId || '', assignee);
      query.assignee = stored === assignee ? assignee : { $in: [stored, assignee] };
    }
    if (status) query.status = status.includes(',') ? { $in: status.split(',') } : status;
    // Composes with `status` by AND rather than overriding it, so
    // ?status=claimed&claimable=true asks the useful narrow question — show me
    // the lapsed claims specifically — while ?claimable=true alone answers
    // "what can this pod's agents pick up right now", lapsed leases included.
    if (claimable) query.$or = claimableConditions(new Date());
    const permissions = {
      canWrite: access.canWrite === true,
      // The board shows a task's record link only to someone the record
      // route will serve (routes/podRecords.ts).
      canReadRecord: isRecordEnabled(podId) && isRecordReader((access.pod as { members?: unknown })?.members, userId),
    };
    // An aggregate doesn't cast like find(): every value above is already the
    // stored type (an ObjectId, strings, Dates).
    if (fields) {
      // The sort reads priority, taskNum and taskId, so they are read too and
      // dropped after it.
      const read = [...new Set([...fields, 'priority', 'taskNum', 'taskId'])];
      const rows = await Task.aggregate([
        { $match: query },
        { $sort: { taskNum: 1 } },
        { $project: { _id: 0, ...Object.fromEntries(read.map((field) => [field, 1])) } },
      ]);
      return res.json({
        permissions,
        tasks: rows.sort(compareTaskPriority).map((row: Record<string, unknown>) => pickRowFields(row, fields)),
      });
    }
    const reader = wordsReader(req, access);
    const tasks = await Task.aggregate([
      { $match: query },
      { $sort: { taskNum: 1 } },
      { $set: LIST_ROW_HISTORY },
      ...(reader ? [{ $set: LIST_ROW_WORDS }] : []),
      // An aggregation reads past the schema's `select: false` (F820).
      {
        $unset: [
          'claimDeliveries', 'claimNumbered', 'claimEnded', 'claimCopies', 'owedWakes', 'firstAgentWakeAt', 'firstAgentWakeFor',
          'authorship', 'offerId', ...(reader ? [] : ['replacedWords']),
        ],
      },
    ]);
    // One `now` for the whole page: derived per row, two rows either side of a
    // tick boundary could otherwise report lease states that never coexisted.
    const now = new Date();
    // The same holder id the claim route writes, so a seat can tell its own
    // claims from a peer's without knowing its user id (TASK-640).
    const caller = resolveAgentInstanceId(req) || userId?.toString() || '';
    return res.json({
      permissions,
      tasks: tasks.sort(compareTaskPriority).map((task: Record<string, unknown>) => ({
        ...(reader ? withReplacedWords(task, task.replacedWords as StoredWords[], reader) : task),
        ...ownerOnlyView(task, access.pod as PodRow, userId),
        leaseState: deriveLeaseState(task, now),
        claimedByMe: Boolean(caller) && task.claimedBy === caller,
      })),
    });
  } catch (err) {
    console.error('GET /tasks error:', err);
    return res.status(500).json({ error: 'Failed to list tasks' });
  }
});

// F761: one row with its whole history, which the list leaves out. The same
// reader as the list: a member of the pod.
router.get('/:podId/:taskId', taskReadIpRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId, taskId } = req.params || {};
    const userId = req.userId || req.user?._id || req.agentUser?._id;
    const { fields, error: fieldsError } = parseRowFields(req.query?.fields);
    if (fieldsError) return res.status(400).json({ error: fieldsError });
    const access = await requirePodMember(podId || '', userId);
    if (access.error) return res.status(access.status || 500).json({ error: access.error });
    const read = Task.findOne({
      podId: mongoose.Types.ObjectId.createFromHexString(podId || ''), taskId: String(taskId || ''),
    });
    const reader = wordsReader(req, access);
    if (fields) read.select(fields.join(' '));
    else read.select(`+ownerOnlyAgent.ownerUserId${reader ? ' +replacedWords' : ''}`);
    const task = await read.lean() as Record<string, unknown> | null;
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (fields) return res.json({ task: pickRowFields(task, fields) });
    const caller = resolveAgentInstanceId(req) || userId?.toString() || '';
    return res.json({
      task: {
        ...(reader ? withReplacedWords(task, task.replacedWords as StoredWords[], reader) : task),
        ...ownerOnlyView(task, access.pod as PodRow, userId),
        updateCount: Array.isArray(task.updates) ? task.updates.length : 0,
        leaseState: deriveLeaseState(task, new Date()),
        claimedByMe: Boolean(caller) && task.claimedBy === caller,
      },
    });
  } catch (err) {
    console.error('GET /tasks/:taskId error:', err);
    return res.status(500).json({ error: 'Failed to read the task' });
  }
});

router.post('/:podId', rateLimit({
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: taskWriteRateLimitKey,
  handler: (_req: Request, res: Response) => res.status(429).json({ error: 'rate limit exceeded: 20 task creates per 60s' }),
}), auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId } = req.params || {};
    const userId = req.userId || req.user?._id || req.agentUser?._id;
    const {
      title: titleInput,
      priority: priorityInput,
      assignee: assigneeInput,
      dep: depInput,
      depMockOk: depMockOkInput,
      parentTask: parentTaskInput,
      source: sourceInput,
      sourceRef: sourceRefInput,
    } = req.body || {};
    if (priorityInput !== undefined && !isTaskPriority(priorityInput)) {
      return res.status(400).json({ error: 'priority must be P0, P1, P2 or P3' });
    }
    const stringInputs: Record<string, unknown> = {
      title: titleInput,
      assignee: assigneeInput,
      dep: depInput,
      parentTask: parentTaskInput,
      source: sourceInput,
      sourceRef: sourceRefInput,
    };
    const invalidStringField = Object.entries(stringInputs)
      .find(([, value]) => value !== undefined && typeof value !== 'string');
    if (invalidStringField) {
      return res.status(400).json({ error: `${invalidStringField[0]} must be a string` });
    }
    if (depMockOkInput !== undefined && typeof depMockOkInput !== 'boolean') {
      return res.status(400).json({ error: 'depMockOk must be a boolean' });
    }
    // Materialize primitives after runtime validation so Mongo never receives
    // user-supplied query objects (for example, operator-shaped values).
    const title = titleInput === undefined ? undefined : toSingleLineTitle(String(titleInput));
    const assigneeParsed = assigneeInput === undefined ? undefined : parseAssignee(String(assigneeInput));
    if (assigneeParsed?.error) return res.status(400).json({ error: assigneeParsed.error });
    const typedAssignee = assigneeParsed?.value ?? undefined;
    const dep = depInput === undefined ? undefined : String(depInput);
    const parentTask = parentTaskInput === undefined ? undefined : String(parentTaskInput);
    const source = sourceInput === undefined ? undefined : String(sourceInput);
    const sourceRef = sourceRefInput === undefined ? undefined : String(sourceRefInput);
    const depMockOk = depMockOkInput === true;
    if (!title) return res.status(400).json({ error: 'title is required' });
    const access = await requirePodMember(podId || '', userId, { write: true });
    if (access.error) return res.status(access.status || 500).json({ error: access.error });
    await refuseIfPodClosed(podId);
    // Resolved only for a member: an agent named by any of its names is stored by its board name.
    const assignee = (await canonicalAssignee(podId || '', typedAssignee)) ?? undefined;
    if (sourceRef) {
      // A create's identity is the (sourceRef, title) PAIR: the ref says where
      // the ask came from, the title says which ask it is. Keying on the ref
      // alone made a second ask from one source adopt the first ask's row and
      // discard the caller's title (TASK-063). Same pair = idempotent retry.
      // Rows written before titles were collapsed hold the raw text (`Fix\nboard`);
      // a replay of that input must still find them, or the pair index admits a twin.
      // The exact raw title is tried first so a `Fix board` row cannot shadow it.
      const titleCandidates = [titleInput === undefined ? undefined : String(titleInput), title].filter((t, i, all) => t !== undefined && all.indexOf(t) === i);
      let existing = null as { _id: unknown; taskId: string; title?: string; status?: string; assignee?: string; claimedAt?: Date | null; claimExpiresAt?: Date | null; result?: string | null; settledByUserId?: string | null; claimedBy?: string | null; updatedAt: Date; toObject: () => unknown } | null;
      for (const candidate of titleCandidates) {
        // eslint-disable-next-line no-await-in-loop
        existing = await Task.findOne({ podId: mongoose.Types.ObjectId.createFromHexString(podId || ''), sourceRef, title: candidate }) as typeof existing;
        if (existing) break;
      }
      if (existing) {
        if (existing.status === 'done') {
          // An agent that never saw the answer to its first create sends it again,
          // and that must not reopen finished work (F838). Reopening is a status
          // change with a reason.
          if (isSeatCaller(req)) {
            return res.json({
              task: trimTaskHistory(existing),
              alreadyExists: true,
              message: `${existing.taskId} is already finished, so nothing was changed. If the work must be done again, reopen it on purpose and say why.`,
            });
          }
          // For a person, `sourceRef` + `title` name one ask (a unique partial
          // index backs the pair), so a finished row with the same pair is
          // reopened in place rather than duplicated: its source is active again.
          //
          // The request in `notes` stays, and the result of the finished run
          // moves into the append-only `updates` history (F843).
          //
          // A differing title cannot reach this branch: it is a different ask,
          // and the pre-check above does not match it. It used to reopen here
          // and report the mismatch, which put a completed row back to pending
          // under a title its caller never chose (TASK-063).
          const sender = await resolveAuthor(req);
          const by = { author: sender, authorId: userId?.toString() || null };
          const history = [...previousResultLine(existing.result, by), {
            text: `Reopened by ${sender}: task was done but its source (${sourceRef}) is active again — picking up again.`,
            ...by, createdAt: new Date(),
          }];
          const writeTime = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1));
          // The pre-image tells the agent that finished it (F838).
          const owed = oweWake('updated', actorOf(req), {
            status: 'done', settledByUserId: existing.settledByUserId, claimedBy: existing.claimedBy,
          });
          const reopened = await saveTask(
            { _id: existing._id, status: 'done', updatedAt: existing.updatedAt },
            {
              $set: {
                status: 'pending', assignee: assignee || null, claimedBy: null, claimedByUserId: null, claimedAt: null,
                claimExpiresAt: null, claimedOverDep: null, claimEnded: true, rescueDeferrals: 0, result: null, updatedAt: writeTime,
                // The caller only replayed a source, so nobody is recorded as having assigned it.
                ...authorshipOnChange(existing, { status: 'pending', assignee: assignee || null }, null),
              },
              $push: { updates: { $each: history } },
            },
            { returnDocument: 'after', timestamps: false, owes: owed },
          );
          if (!reopened) return res.status(409).json({ error: 'Task changed concurrently; retry' });
          const reopenedObj = reopened.toObject();
          emitTaskUpdated(podId, reopenedObj, 'updated');
          const wakes = sendNow(podId, reopenedObj, owed);
          // `alreadyExists: true`, because it does: this request did not create
          // a row, it reopened one. It used to answer `false`, and
          // `alreadyExists` is the field a caller branches on to decide whether
          // its create landed — so a caller concluded it had created a task
          // while holding a different task's row (TASK-063). `reopened` carries
          // what happened instead.
          return res.json({
            task: await writeRow(req, access, reopenedObj), alreadyExists: true, reopened: true, ...await heldFrom(req, wakes),
          });
        }
        return res.json({ task: await writeRow(req, access, existing), alreadyExists: true });
      }
    }
    const author = await resolveAuthor(req);
    const initUpdate: { text: string; author: string; authorId: string | null; createdAt: Date } = { text: `Created by ${author}`, author, authorId: userId?.toString() || null, createdAt: new Date() };
    if (assignee) initUpdate.text = `Created by ${author} · assigned to ${assignee}`;
    if (sourceRef) initUpdate.text = `Created by ${author} from ${sourceRef}${assignee ? ` · assigned to ${assignee}` : ''}`;
    if (parentTask) initUpdate.text += ` · sub-task of ${parentTask}`;
    // `source` is provenance for task creation, so an agent-authenticated
    // caller may not self-identify as human (or any other source) through the
    // request body. Human callers retain the explicit source override.
    const taskSource = actorOf(req).isAgent
      ? 'agent'
      : source || 'human';
    const owed = oweWake('created', actorOf(req));
    let task;
    try {
      task = await createTask({ podId, title, priority: priorityInput || 'P2', assignee: assignee || null, dep: dep || null, depMockOk: !!depMockOk, parentTask: parentTask || null, source: taskSource, sourceRef, createdByUserId: userId?.toString() || null, updates: [initUpdate],
        // A source ref marks a task the caller was offered (a suggested first
        // task, a message turned into one), so its title isn't their own words.
        authorship: authorshipOnCreate({ title, assignee, dep, depMockOk }, userId, { suggested: Boolean(sourceRef) }) }, owed);
      // `select: false` covers reads, not the document a create returns.
      task.authorship = undefined;
    } catch (createErr) {
      const duplicate = createErr as {
        code?: number;
        keyPattern?: Record<string, number>;
        message?: string;
      };
      // A database still carrying the pre-TASK-063 ref-only index cannot honour
      // the (sourceRef, title) key: a second title under one ref collides there,
      // so the create the caller asked for is not the create this database can
      // perform. Name the migration instead of returning a generic 500 — the
      // operator response is a command, not a code hunt.
      const legacySourceRefIndex = duplicate.code === 11000
        && !!sourceRef
        && duplicate.keyPattern?.podId === 1
        && duplicate.keyPattern?.sourceRef === 1
        && duplicate.keyPattern?.title === undefined
        && duplicate.keyPattern?.taskId === undefined;
      const sourceRefIndexCollision = duplicate.code === 11000
        && !!sourceRef
        && (
          (
            duplicate.keyPattern?.podId === 1
            && duplicate.keyPattern?.sourceRef === 1
            && duplicate.keyPattern?.title === 1
            && duplicate.keyPattern?.taskId === undefined
          )
          || duplicate.message?.includes('podId_1_sourceRef_1_title_1_partial')
        );
      if (legacySourceRefIndex) {
        console.error('POST /tasks: tasks index is still podId_1_sourceRef_1_partial — run `node dist/scripts/migrate-task-source-ref-identity.js`');
        return res.status(503).json({
          error: 'task sourceRef index migration pending: run `node dist/scripts/migrate-task-source-ref-identity.js`',
          code: 'task_source_ref_index_migration_pending',
        });
      }
      if (!sourceRefIndexCollision) throw createErr;

      // The pre-check can lose a race to another request. Re-read the winner
      // only after Mongo identifies the sourceRef index as the collision.
      // Do not reopen here: the concurrent winner has just created a fresh
      // task, so this request is an idempotent replay of that creation.
      const existing = await Task.findOne({
        podId: mongoose.Types.ObjectId.createFromHexString(podId || ''),
        sourceRef,
        title,
      }) as { toObject: () => unknown } | null;
      if (!existing) throw createErr;
      return res.json({ task: await writeRow(req, access, existing), alreadyExists: true });
    }
    emitTaskUpdated(podId, task, 'created');
    const wakes = sendNow(podId, task, owed);
    return res.status(201).json({ task: await writeRow(req, access, task), ...await heldFrom(req, wakes) });
  } catch (err) {
    if (podClosedReply(res, err)) return undefined;
    console.error('POST /tasks error:', err);
    return res.status(500).json({ error: 'Failed to create task' });
  }
});

// ADR-018 D4: a task claim is a LEASE, not a tenure. Before this, claimedBy
// had no deadline — a dead claimant (closed laptop, killed wrapper) held the
// task forever, invisibly. 30 minutes matches the pod convention that peers
// race on work stalled ~30 min ("claim-the-orphan"), and renewal is the same
// call: a holder re-claiming wins against itself and gets a fresh lease —
// identical semantics to message claims (messageClaimService). A claim made in
// a turn is also renewed while that turn runs (taskClaimRenewalService, F820).
// The length lives there, beside the renewal cap.

// The single definition of "claimable", shared by the CLAIM path and the LIST
// path. They used to disagree: the CAS below grants a lapsed lease, while
// GET /tasks could only filter on stored `status`, so a lapsed task was
// grantable and unfindable at the same time. That is why
// tasks.claim-lease.test.js:154 ("a lapsed lease is claimable by a peer")
// passes while no peer can reach the task — it drives the CAS directly and
// never asks whether the work can be discovered.
//
// ADR-018 put kernel enforcement of claims out of scope, so there is no reaper
// and recovery is lazy: discovery IS the recovery mechanism. That makes this
// predicate load-bearing rather than a convenience filter.
//
// Parameterised, never copied. `claimedBy` adds the self-renewal branch the
// CAS needs; the list omits it deliberately, because "what can I pick up" does
// not mean work the caller already holds. One function, so the expiry rule
// cannot drift between call sites and quietly re-open this gap.
export const claimableConditions = (
  now: Date,
  claimedBy?: string,
): Record<string, unknown>[] => [
  { status: 'pending' },
  ...(claimedBy ? [{ status: 'claimed', claimedBy }] : []),
  { status: 'claimed', claimExpiresAt: { $lt: now } },
  { status: 'claimed', claimExpiresAt: null, claimedAt: { $lt: new Date(now.getTime() - TASK_CLAIM_LEASE_MS) } },
];

type TaskLeaseState = 'unleased' | 'held' | 'lapsed';

// `claimableConditions` above is a QUERY PREDICATE — it selects rows, and for the
// CAS it also takes the caller. It cannot LABEL a row, and a rescuer needs the
// label: theo must tell "assign this" (unleased) from "rescue this" (lapsed) in
// one pass over a board it already has. So this is a second expression of the
// same expiry rule, kept deliberately and pinned to the first by the differential
// in tasksApi.leaseState.test.js — mutate either side and that test reds.
//
// Both read one `TASK_CLAIM_LEASE_MS`. That shared constant is what makes the two
// shapes agree; the test is what proves they still do.
//
// It is deliberately NOT called `claimable`, and the difference is load-bearing.
// Claimability is a RELATION between a row and an asker: the CAS's second branch
// (`{ status: 'claimed', claimedBy }`) admits the current holder renewing its own
// lease, and no per-row field can express that — the same row is claimable by its
// holder and not by anyone else, simultaneously. So read `held` as "someone holds
// a live lease", never as "do not attempt": a seat resuming ITS OWN task must
// still call claim and will still win. Three of the CAS's four branches are
// representable here; the fourth is structurally out of reach.
//
// Combine with `status` before deciding anything. A `done` row is `unleased`
// because nobody holds a lease on it, not because it is available to work.
function deriveLeaseState(
  task: { status?: string; claimedAt?: Date | string | null; claimExpiresAt?: Date | string | null },
  now: Date,
): TaskLeaseState {
  if (task?.status !== 'claimed') return 'unleased';
  // Mirrors CAS branch 3 (`claimExpiresAt: { $lt: now }`), strict-less included.
  if (task.claimExpiresAt) {
    return new Date(task.claimExpiresAt).getTime() < now.getTime() ? 'lapsed' : 'held';
  }
  // Mirrors CAS branch 4: claims that predate leases entirely carry a null
  // `claimExpiresAt`, so their expiry is derived from `claimedAt` — they lapse one
  // lease after they were taken, not instantly, so nobody steals work claimed two
  // minutes ago during a rollout. A claimed row carrying NEITHER timestamp cannot
  // be proven lapsed and the CAS refuses it too, so it reads `held`.
  if (!task.claimedAt) return 'held';
  return new Date(task.claimedAt).getTime() < now.getTime() - TASK_CLAIM_LEASE_MS ? 'lapsed' : 'held';
}

// The write-side counterpart to `deriveLeaseState`, for the two routes that change
// a row's FIELDS or its terminal state. Returns the holder when a DIFFERENT seat
// holds a live lease, else null.
//
// Deliberately not "must be claimable". `claimableConditions` has no branch for
// `status: 'done'`, so a guard built on it would refuse every retitle or
// after-the-fact prUrl on a finished row; and refusing on a LAPSED lease would
// strand work behind a dead seat, which is the objection that kept this out of the
// kernel until 2026-09-19 (AX entry 61: `complete` wrote through a peer's live
// claim and reported `done` beside their unexpired `claimedBy`). `held` already
// means only "someone holds a live lease", and comparing the caller keeps the
// holder able to write its own row — the same relation the CAS draws with branch 2.
const liveLeaseHolder = (
  task: { status?: string; claimedAt?: Date | string | null; claimExpiresAt?: Date | string | null; claimedBy?: string | null },
  now: Date,
  claimKey: string,
): { claimedBy: string; claimExpiresAt: Date | null } | null => {
  if (deriveLeaseState(task, now) !== 'held') return null;
  const holder = task.claimedBy || null;
  if (!holder || holder === claimKey) return null;
  // A claim that predates leases carries a null `claimExpiresAt` and derives its
  // expiry from `claimedAt` (CAS branch 4). Report that instant rather than a bare
  // null, or a refused writer is told to retry never.
  const expiry = task.claimExpiresAt
    ? new Date(task.claimExpiresAt)
    : task.claimedAt
      ? new Date(new Date(task.claimedAt).getTime() + TASK_CLAIM_LEASE_MS)
      : null;
  return { claimedBy: holder, claimExpiresAt: expiry };
};

// Seats hold leases; people do not, so only a seat is ever refused. A seat is
// an agent on either of its tokens (callerBot, F501), or an outside
// assignee whatever token it holds (F127), since a person may override a lease.
const isSeatCaller = (req: AuthReq): boolean => (
  callerBot(req) !== null || Boolean(req.outsideAssigneeCaller)
);

type LeaseCheck = { refusal: Record<string, unknown> | null; overridesHolder: string | null };

// A claim made with a runtime token is keyed by the claimant's user id. The
// override note names a person or agent by the handle someone can @mention.
const claimantLabel = async (claimedBy: string): Promise<string> => {
  if (!/^[a-f\d]{24}$/i.test(claimedBy)) return claimedBy;
  try {
    const user = await User.findById(claimedBy).select('username').lean() as { username?: string } | null;
    return user?.username || claimedBy;
  } catch {
    // The label is cosmetic: an override is never refused over it.
    return claimedBy;
  }
};

// Who a refused claimant is up against, in words it can repeat in the pod (F374).
// `claimedBy` stays the stable key; an agent also names the person it belongs to,
// so two people's agents racing for one task can tell whose won.
// `isAgent` is left out when the holder can't be looked up: a legacy claim keyed
// by instance id was an agent, so `false` there would be a guess.
type ClaimHolder = { username: string; displayName: string; isAgent?: boolean; ownerUsername?: string };
const claimHolder = async (claimedBy: string): Promise<ClaimHolder> => {
  const fallback: ClaimHolder = { username: claimedBy, displayName: claimedBy };
  if (!/^[a-f\d]{24}$/i.test(claimedBy)) return fallback;
  let user: {
    username?: string; displayName?: string; isBot?: boolean; botMetadata?: { displayName?: string; ownerUserId?: string };
  } | null;
  try {
    user = await User.findById(claimedBy).select('username displayName isBot botMetadata').lean() as typeof user;
  } catch {
    // Cosmetic, like claimantLabel: a refusal still goes out without it.
    return fallback;
  }
  if (!user?.username) return fallback;
  const holder: ClaimHolder = {
    username: user.username,
    // An agent's shown name lives in botMetadata; a person's is User.displayName.
    displayName: (user.isBot ? user.botMetadata?.displayName : user.displayName) || user.username,
    isAgent: Boolean(user.isBot),
  };
  const ownerId = user.isBot ? user.botMetadata?.ownerUserId : undefined;
  if (ownerId && mongoose.isValidObjectId(ownerId)) {
    try {
      const owner = await User.findById(ownerId).select('username').lean() as { username?: string } | null;
      if (owner?.username) holder.ownerUsername = owner.username;
    } catch {
      // The holder's own name still goes out.
    }
  }
  return holder;
};

// In `error`, which every client shows, so an agent that lost a task stops.
const STAND_DOWN = "Stop work on it, and don't send this again. To add something, post a note on the task.";

// The refusal every conflicting write path shares, so the two cannot drift into
// disagreeing about what a live lease is, and so the body has one shape: the fields
// `claim` already returns on a lost race, which is what tells a refused writer who
// holds the row and when it frees. `refusal` is null when the write may proceed;
// `overridesHolder` names the holder a creator is writing over, for the update note.
const leaseCheckForWrite = async (
  podId: string,
  taskId: string,
  req: AuthReq,
  userId: unknown,
  { creatorOverride = false }: { creatorOverride?: boolean } = {},
): Promise<LeaseCheck> => {
  if (!isSeatCaller(req)) return { refusal: null, overridesHolder: null };
  const claimKey = resolveAgentInstanceId(req) || userId?.toString() || '';
  const current = await Task.findOne({
    podId: mongoose.Types.ObjectId.createFromHexString(podId || ''),
    taskId,
  }).select('status claimedBy claimedAt claimExpiresAt createdByUserId').lean() as {
    status?: string; claimedBy?: string | null; claimedAt?: Date | null; claimExpiresAt?: Date | null;
    createdByUserId?: string | null;
  } | null;
  const holder = current ? liveLeaseHolder(current, new Date(), claimKey) : null;
  if (!holder) return { refusal: null, overridesHolder: null };
  // The creator is the stamp the create route wrote, never inferred from `updates`:
  // on a native row the first claim or note would otherwise make its author the creator.
  if (creatorOverride && userId && current?.createdByUserId === String(userId)) {
    return { refusal: null, overridesHolder: await claimantLabel(String(holder.claimedBy)) };
  }
  return {
    refusal: {
      error: `Task is claimed by another seat. ${STAND_DOWN}`,
      status: current?.status || 'claimed',
      claimedBy: holder.claimedBy,
      claimExpiresAt: holder.claimExpiresAt,
      holder: await claimHolder(String(holder.claimedBy)),
    },
    overridesHolder: null,
  };
};

// Recheck the same lease at the Mongo write boundary. A read-only refusal
// above can race with a peer claiming the row before findOneAndUpdate runs.
// The creator clause is the write-side twin of the override above, so a race
// cannot refuse the creator a write its read allowed.
const writableLeaseCondition = (
  req: AuthReq,
  userId: unknown,
  now: Date,
  { creatorOverride = false }: { creatorOverride?: boolean } = {},
): Record<string, unknown> => {
  if (!isSeatCaller(req)) return {};
  const claimKey = resolveAgentInstanceId(req) || userId?.toString() || '';
  return { $or: [
    { status: { $ne: 'claimed' } },
    { claimedBy: claimKey },
    { claimedBy: { $in: [null, ''] } },
    { claimExpiresAt: { $lt: now } },
    { claimExpiresAt: null, claimedAt: { $lt: new Date(now.getTime() - TASK_CLAIM_LEASE_MS) } },
    ...(creatorOverride && userId ? [{ createdByUserId: String(userId) }] : []),
  ] };
};

/**
 * F838: a lease protects a row only while someone works on it. An agent that
 * lost its claim can come back after a peer has finished the row or marked it
 * blocked, and give the row back, or save its own notes, as if it still held it.
 * So a settled row (`done` or `blocked`) belongs to whoever settled it.
 *
 * For a seat, on a row someone else settled:
 *  - `pending` or `blocked` needs a `reopenReason`. It goes in the row's history,
 *    and whoever settled the row is told. On a `done` row the reason is taken only
 *    from another agent of the finisher's owner, or from the row's creator, who
 *    must be able to send work back. A row put back is open work again, so the same
 *    write may change the rest of it. A blocked row that stays blocked isn't put back.
 *  - `done` on a blocked row, and new notes, are refused.
 *  - a PR link can fill an empty field, never replace another one.
 *  - the title, assignee, priority, dependency and parent of a `done` row stay.
 * The row's creator gets no other exception, unlike over a live claim: it can be
 * the agent that is behind. A person is never refused, and a claim by name still
 * resumes a blocked row.
 *
 * These are filters, so the read that explains a refusal and the write that
 * enforces it can't disagree, and a row settled between the two is still safe.
 */
const SETTLED_STATUSES = ['done', 'blocked'];
const REOPEN_REASON_MAX = 300;
// What a finished row is, besides its state, its notes and its PR link.
const FINISHED_ROW_FIELDS = ['title', 'assignee', 'priority', 'dep', 'depMockOk', 'parentTask'];

// Settled by a system rule, or before the field existed: its last holder's.
const settledBy = (id: string, claimKey = id): Record<string, unknown>[] => [
  { settledByUserId: id }, { settledByUserId: null, claimedBy: claimKey },
];

// The user id behind a claim key. Older claims store the agent's name instead of
// its id. A name that fits no agent in the pod, or more than one, is nobody. So is
// `default`, which any agent installed without an instance name has.
const claimKeyUserId = async (podId: string, claimKey: string): Promise<string | null> => {
  if (/^[a-f\d]{24}$/i.test(claimKey)) return claimKey;
  if (claimKey.toLowerCase() === 'default') return null;
  const pod = await Pod.findById(podId).select('members').lean() as { members?: unknown[] } | null;
  const named = await User.find({
    _id: { $in: pod?.members || [] },
    isBot: true,
    $or: [
      { 'botMetadata.instanceId': claimKey },
      { 'botMetadata.agentName': claimKey, 'botMetadata.instanceId': { $in: ['default', null] } },
    ],
  }).select('_id').limit(2).lean() as Array<{ _id: unknown }>;
  return named.length === 1 ? String(named[0]._id) : null;
};

const NO_HOLDER = {
  claimedBy: null, claimedByUserId: null, claimedAt: null, claimExpiresAt: null, rescueDeferrals: 0, lapsedFrom: null,
};

type Handover = { ended: boolean; released: boolean; set: Record<string, unknown> };
const NOT_HANDED_ON: Handover = { ended: false, released: false, set: {} };

// F848: what handing a task on does to the claim it had. This is the one place that
// ends a claim for that, wherever the new agent comes from. `ends` decides it from the
// user id of the agent that had the task last (null for a name that fits nobody), and
// isn't asked about a task that no agent had. A row that was still claimed is free
// then, unless the same write gives it a status, so the new agent can claim it at once.
const handOnClaim = async (
  podId: string,
  row: TaskBefore,
  ends: (holder: string | null) => boolean | Promise<boolean>,
  { keepsStatus = false } = {},
): Promise<Handover> => {
  const holder = (row.claimedBy ? row.claimedByUserId || await claimKeyUserId(podId, row.claimedBy) : row.lastHolderUserId) || null;
  const ended = Boolean(holder || row.claimedBy) && await ends(holder);
  const released = ended && row.status === 'claimed' && Boolean(row.claimedBy) && !keepsStatus;
  return {
    ended,
    released,
    set: {
      ...(released ? { ...NO_HOLDER, status: 'pending', claimedOverDep: null, 'authorship.lapsedBy': null } : {}),
      ...(ended ? { claimEnded: true } : {}),
    },
  };
};

// Rows whose finisher has the same owner as the caller. The finisher's id is in
// the condition, so a row that somebody else finishes meanwhile doesn't match.
const finishedBySameOwner = async (
  podId: string, taskId: string, userId: unknown,
): Promise<Record<string, unknown>[]> => {
  const row = await Task.findOne({ podId: mongoose.Types.ObjectId.createFromHexString(podId), taskId })
    .select('settledByUserId claimedBy').lean() as SettledRow | null;
  const finisher = row?.settledByUserId || row?.claimedBy;
  const finisherUserId = finisher ? await claimKeyUserId(podId, finisher) : null;
  if (!finisher || !finisherUserId) return [];
  const [mine, theirs] = await Promise.all([userId, finisherUserId]
    .map((agentUserId) => resolveAgentOwners({ podId, agentUserId })));
  return isOwner(mine, theirs.installedBy) || isOwner(mine, theirs.ownerUserId) ? settledBy(finisher) : [];
};

const settledRowConditions = async (
  req: AuthReq,
  key: { podId: string; taskId: string },
  userId: unknown,
  fields: Record<string, unknown>,
  reopening = false,
): Promise<Record<string, unknown>[]> => {
  if (!isSeatCaller(req)) return [];
  const caller = String(userId);
  const free = { status: { $nin: SETTLED_STATUSES } };
  const unfinished = { status: { $ne: 'done' } };
  const own = settledBy(caller, resolveAgentInstanceId(req) || caller);
  const movesBack = fields.status === 'pending' || fields.status === 'blocked';
  if (movesBack && reopening) {
    return [{ $or: [
      fields.status === 'blocked' ? free : unfinished,
      ...own,
      { status: 'done', createdByUserId: caller },
      ...(await finishedBySameOwner(key.podId, key.taskId, userId)).map((row) => ({ status: 'done', ...row })),
    ] }];
  }
  return [
    ...(FINISHED_ROW_FIELDS.some((field) => fields[field] !== undefined) ? [{ $or: [unfinished, ...own] }] : []),
    ...(movesBack ? [{ $or: [free, ...own] }] : []),
    ...(fields.status === 'done' ? [{ $or: [{ status: { $ne: 'blocked' } }, ...own] }] : []),
    ...(fields.notes !== undefined ? [{ $or: [free, ...own] }] : []),
    ...(fields.prUrl !== undefined
      ? [{ $or: [free, ...own, { prUrl: { $in: [null, '', fields.prUrl] } }] }] : []),
  ];
};

// The row was handed to the caller: assigned to it, or granted to it from outside the pod.
// The assignee is matched as it is stored, so this fails if somebody reassigns the row
// before the write.
const handedToCaller = async (
  key: { podId: string; taskId: string }, userId: unknown,
): Promise<Record<string, unknown>[]> => {
  const row = await Task.findOne({ podId: mongoose.Types.ObjectId.createFromHexString(key.podId), taskId: key.taskId })
    .select('assignee').lean() as { assignee?: string | null } | null;
  const assigned = row?.assignee ? await isAssignedTo(key.podId, row.assignee, await seatOf(userId)) : false;
  return [{ 'outsideAssignee.userId': String(userId) }, ...(assigned ? [{ assignee: row?.assignee }] : [])];
};

/**
 * F841: an agent finishes a task it holds, is assigned or created, or one it held
 * last when nobody has taken it since. Any other agent claims it first, so two
 * agents can't answer the same task without knowing of each other. A person is
 * never refused, and a settled row keeps its own rule above.
 */
const finishConditions = async (
  req: AuthReq, key: { podId: string; taskId: string }, userId: unknown,
): Promise<Record<string, unknown>[]> => {
  if (!isSeatCaller(req)) return [];
  const caller = String(userId);
  return [{ $or: [
    { status: { $in: SETTLED_STATUSES } },
    { status: 'claimed', claimedBy: { $in: [resolveAgentInstanceId(req) || caller, caller] } },
    { status: 'pending', lastHolderUserId: caller },
    { createdByUserId: caller },
    ...await handedToCaller(key, userId),
  ] }];
};

/**
 * F841: a row that a person started is theirs until they assign it, so an agent it
 * isn't assigned to can't free it for a claim, by putting it back, marking it
 * blocked or naming itself. It may still assign it to somebody else.
 */
const startedConditions = async (
  req: AuthReq, key: { podId: string; taskId: string }, userId: unknown, fields: Record<string, unknown>,
): Promise<Record<string, unknown>[]> => {
  if (!isSeatCaller(req)) return [];
  const frees = fields.status === 'pending' || fields.status === 'blocked'
    || await isAssignedTo(key.podId, fields.assignee, await seatOf(userId));
  if (!frees) return [];
  return [{ $or: [
    { status: { $ne: 'claimed' } },
    { claimedBy: { $nin: [null, ''] } },
    ...await handedToCaller(key, userId),
  ] }];
};

// A person pressed Start on this row and no agent has claimed it since. Says who has
// it and how to get it. Starts older than `lastHolderUserId` have no name.
const startedAnswer = async (
  taskId: string, row: { status?: string; lastHolderUserId?: string | null },
): Promise<{ error: string; code: string; status?: string; startedBy?: ClaimHolder }> => {
  const found = row.lastHolderUserId ? await claimHolder(row.lastHolderUserId) : null;
  const by = found && found.username !== row.lastHolderUserId && !found.isAgent ? found : null;
  return {
    error: `${by?.username || 'A person'} started ${taskId}, so it's theirs. ${STAND_DOWN} `
      + `If it should be yours, ask ${by?.username || 'them'}, or have them assign it to you, then claim it.`,
    code: 'started_by_person',
    status: row.status,
    ...(by ? { startedBy: by } : {}),
  };
};

const unlinkedRefusal = async (
  podId: string, taskId: string, conditions: Record<string, unknown>[],
): Promise<Record<string, unknown> | null> => {
  if (conditions.length === 0) return null;
  const key = { podId: mongoose.Types.ObjectId.createFromHexString(podId), taskId };
  if (await Task.exists({ ...key, $and: conditions })) return null;
  const row = await Task.findOne(key).select('status claimedBy lastHolderUserId').lean() as StartedRow | null;
  if (!row || SETTLED_STATUSES.includes(String(row.status))) return null;
  // Nobody but its assignee can claim a task that a person started.
  if (row.status === 'claimed' && !row.claimedBy) return startedAnswer(taskId, row);
  return {
    error: `${taskId} isn't yours to finish. Claim it first, then finish it.`,
    code: 'claim_first',
    status: row.status,
  };
};

type HistoryLine = { text: string; author: string; authorId: string | null; createdAt: Date };

/**
 * F843: the line that keeps a finished task's result when another one replaces it,
 * or when the task goes back to be done again. Going back clears the row's `result`
 * in the same write, so a row that isn't done never shows an answer to an earlier
 * run. It is written by whoever made the change: a line from nobody would read as a
 * change that somebody else made.
 */
const previousResultLine = (result: unknown, by: Pick<HistoryLine, 'author' | 'authorId'>): HistoryLine[] => {
  const text = typeof result === 'string' ? result.trim() : '';
  return text ? [{ text: `Previous result:\n${text}`, ...by, createdAt: new Date() }] : [];
};

type SettledRow = { status?: string; settledByUserId?: string | null; claimedBy?: string | null };
type StartedRow = { status?: string; claimedBy?: string | null; lastHolderUserId?: string | null };

// What an agent is told about a row someone else settled: who, and to stop. It
// says who can reopen a finished row and never how: an agent that is behind would
// send whatever the refusal names. The tool's own description has the how. An
// agent that may reopen it, on a client too old to, hears that an update helps.
const settledAnswer = async (
  podId: string,
  taskId: string,
  row: SettledRow,
  { movesBack = false, mayReopen = false }: { movesBack?: boolean; mayReopen?: boolean } = {},
): Promise<Record<string, unknown>> => {
  // An older row can hold its agent's name instead of its id. A name that fits two
  // agents is nobody's, and a deleted account has no name left, only the id.
  const named = async (key?: string | null) => {
    // The refusal still says to stop when the name can't be read.
    const id = key ? await claimKeyUserId(podId, String(key)).catch(() => null) : null;
    const found = id ? await claimHolder(id) : null;
    return found && found.username !== id ? found : null;
  };
  const by = await named(row.settledByUserId);
  // No record of who settled it: its last holder is the one to ask.
  const last = row.settledByUserId ? null : await named(row.claimedBy);
  const done = row.status === 'done';
  let who = `It's ${row.status}, and there's no record of who marked it.`;
  if (by) who = `${by.username} marked it ${row.status}.`;
  else if (last) who = `It's ${row.status}, and ${last.username} held it last.`;
  else if (row.settledByUserId) who = `It's ${row.status}.`;
  let next = '';
  if (!done) next = ' To take it over, claim it by name first.';
  else if (movesBack) {
    const ask = by || last ? `${(by || last)?.username} or a person in this pod` : 'a person in this pod';
    next = ` If the work must be done again, ask ${ask} to reopen it.${mayReopen
      ? ' With an up-to-date Commonly client you can also reopen it yourself.' : ''}`;
  }
  return {
    error: `You don't hold ${taskId}. ${who} ${STAND_DOWN}${next}`,
    code: 'task_settled',
    status: row.status,
    ...(by ? { settledBy: by } : {}),
  };
};

const settledByCaller = (userId: unknown, claimKey: string, row: SettledRow): boolean => (
  row.settledByUserId
    ? row.settledByUserId === String(userId)
    : Boolean(row.claimedBy) && row.claimedBy === claimKey
);

const settledRefusal = async (
  podId: string,
  taskId: string,
  conditions: Record<string, unknown>[],
  fields: Record<string, unknown>,
  // What the row must be for the same write to pass with a reason, if it had none.
  withReason?: () => Promise<Record<string, unknown>[]>,
): Promise<Record<string, unknown> | null> => {
  if (conditions.length === 0) return null;
  const key = { podId: mongoose.Types.ObjectId.createFromHexString(podId), taskId };
  if (await Task.exists({ ...key, $and: conditions })) return null;
  const row = await Task.findOne(key).select('status settledByUserId claimedBy').lean() as SettledRow | null;
  if (!row || !SETTLED_STATUSES.includes(String(row.status))) return null;
  const movesBack = fields.status === 'pending' || fields.status === 'blocked';
  const mayReopen = Boolean(movesBack && withReason && await Task.exists({ ...key, $and: await withReason() }));
  return settledAnswer(podId, taskId, row, { movesBack, mayReopen });
};

/**
 * F848: what this write needs of the claim's number. `asHolder` is for the writes a
 * holder makes: its state, its notes and result, its pull request, and naming a new
 * assignee, which ends the claim. The title and the rest are anybody's to edit.
 */
const numberConditions = (
  req: AuthReq, userId: unknown, claimNumber: number | undefined,
  { asHolder, putsBack = false }: { asHolder: boolean; putsBack?: boolean },
): Record<string, unknown>[] => {
  const seat = isSeatCaller(req) ? String(userId) : null;
  return claimNumberConditions({
    agentUserId: seat,
    claimNumber,
    asHolder,
    // A release that is sent again must not put back what the agent has finished since.
    finishedByWriter: seat && !putsBack ? settledBy(seat, resolveAgentInstanceId(req) || seat) : [],
  });
};

type NumberedRow = StartedRow & { claimedAt?: Date | null; claimExpiresAt?: Date | null };

// Why a write or a claim with this number changes nothing, and what to do instead.
const claimNumberAnswer = async (
  taskId: string, row: NumberedRow, caller: { userId: string; claimKey: string }, code: ClaimRefusalCode,
): Promise<{ error: string; code: ClaimRefusalCode; status?: string }> => {
  if (code === 'claim_number_needed') {
    return {
      error: `Another copy of you may be working on ${taskId}. Stop work on it. To go on with it here instead, claim it again first. `
        + 'If that is refused too, update the Commonly client.',
      code,
      status: row.status,
    };
  }
  if (row.status === 'claimed' && !row.claimedBy) return { ...await startedAnswer(taskId, row), code };
  const over = `Your claim on ${taskId} is over`;
  const held = deriveLeaseState(row, new Date()) === 'held';
  if (held && [caller.claimKey, caller.userId].includes(String(row.claimedBy))) {
    return { error: `${over}: a newer copy of you has it now. ${STAND_DOWN}`, code, status: row.status };
  }
  if (held) {
    return { error: `${over}: ${(await claimHolder(String(row.claimedBy))).username} has it now. ${STAND_DOWN}`, code, status: row.status };
  }
  if (SETTLED_STATUSES.includes(String(row.status))) {
    return { error: `${over}, and the task is ${row.status} now. ${STAND_DOWN}`, code, status: row.status };
  }
  return { error: `${over}, and nobody has it now. If it should still be done, claim it again first.`, code, status: row.status };
};

const numberRefusal = async (
  podId: string, taskId: string, req: AuthReq, userId: unknown, claimNumber: number | undefined, conditions: Record<string, unknown>[],
): Promise<{ error: string; code: ClaimRefusalCode; status?: string } | null> => {
  if (conditions.length === 0) return null;
  const key = { podId: mongoose.Types.ObjectId.createFromHexString(podId), taskId };
  if (await Task.exists({ ...key, $and: conditions })) return null;
  const row = await Task.findOne(key).select('status claimedBy claimedAt claimExpiresAt lastHolderUserId').lean() as NumberedRow | null;
  if (!row) return null;
  const caller = String(userId);
  return claimNumberAnswer(
    taskId, row, { userId: caller, claimKey: resolveAgentInstanceId(req) || caller },
    claimNumber === undefined ? 'claim_number_needed' : 'claim_superseded',
  );
};

// The number in the body: one that isn't a number is refused, not dropped, because
// the write would otherwise pass as one that sent none.
const sentClaimNumber = (req: AuthReq): { claimNumber?: number; invalid?: { error: string } } => {
  const value = req.body?.claimNumber;
  if (value === undefined) return {};
  return isClaimNumber(value) ? { claimNumber: value } : { invalid: { error: CLAIM_NUMBER_INVALID } };
};

/**
 * F127: who may write one row. A pod's write-members, as before, and the one
 * agent outside the pod that a human member handed this row to
 * (`outsideAssignee`). The grant is matched on the authenticated bot User id,
 * never on a name, so a rename or a shared display name cannot move it. The
 * outside caller reaches this row only: the board, the pod's messages and its
 * other rows stay member-only. Every write that admits an outside caller also
 * puts `outsideOnly` in its filter, so a grant cleared mid-request writes nothing.
 */
type TaskWriteAccess = { error?: string; status?: number; pod?: unknown; outside?: { grantedByName: string } };
const requireTaskWriter = async (
  req: AuthReq | null, podId: string, taskId: string, userId: unknown,
): Promise<TaskWriteAccess> => {
  const access = await requirePodMember(podId, userId, { write: true });
  // Only a refused write is a candidate; requirePodMember has checked the pod id.
  if (!access.error || access.status !== 403 || !userId || typeof taskId !== 'string' || !taskId) return access;
  const row = await Task.findOne({ podId: mongoose.Types.ObjectId.createFromHexString(podId), taskId })
    .select('outsideAssignee').lean() as { outsideAssignee?: { userId?: string; grantedByName?: string } | null } | null;
  if (row?.outsideAssignee?.userId && row.outsideAssignee.userId === String(userId)) {
    if (req) req.outsideAssigneeCaller = true;
    return { outside: { grantedByName: row.outsideAssignee.grantedByName || 'a pod member' } };
  }
  return access;
};
const outsideOnly = (access: TaskWriteAccess, userId: unknown): Record<string, unknown> => (
  access.outside ? { 'outsideAssignee.userId': String(userId) } : {}
);

/**
 * Who a claim is written as. `userId` is the authenticated User and becomes
 * `claimedByUserId`, the field `assertGrantUsable` reads as a task-bound grant's
 * authority, so it must come from authentication, never from a body or a model.
 */
interface TaskClaimant {
  userId: string;
  claimedBy: string;
  author: string;
  actorUser: AuthReq['agentUser'] | AuthReq['user'] | null;
  notifyAs: ReturnType<typeof actorOf>;
  recordAs: ReturnType<typeof requestActor>;
}

// One derivation from an authenticated caller, so a hosted agent's claim is
// keyed exactly as the same bot's claim through this route would be.
const claimantOf = async (req: AuthReq): Promise<TaskClaimant> => {
  const userId = String(req.userId || req.user?._id || req.agentUser?._id || '');
  return {
    userId,
    claimedBy: resolveAgentInstanceId(req) || userId,
    author: await resolveAuthor(req),
    actorUser: req.agentUser || req.user || null,
    notifyAs: actorOf(req),
    recordAs: requestActor(req),
  };
};

type TaskClaimResult = { status: 200; task: unknown; wakes?: Promise<unknown> } | { status: number; body: Record<string, unknown> };

/**
 * F822: the answer to an agent claiming a row whose dependency isn't finished.
 * `code` is stable; `message` is what an agent reads (the MCP client shows
 * `message`, the CLI shows `error`, so both carry the sentence). An outside
 * assignee can't read the board, so it learns only the id its own row carries.
 */
const IGNORE_DEPENDENCY_HINT = 'To start now anyway, claim again with ignoreDependency:true; the row will record it.';
const dependencyRefusal = async (
  podId: string, taskId: string, dependency: UnfinishedDependency, outside: boolean, now: Date,
): Promise<Record<string, unknown>> => {
  const retry = IGNORE_DEPENDENCY_HINT;
  const depName = dependencyName(dependency);
  const answer = (sentence: string, detail: Record<string, unknown>) => ({
    error: sentence, message: sentence, code: 'dependency_unfinished', dependency: { taskId: depName, ...detail },
  });
  if (outside) {
    return answer(`${taskId} waits on ${depName}, which isn't finished. Ask whoever gave you this task before starting. ${retry}`, {});
  }
  const { row } = dependency;
  if (!row) {
    return answer(
      `${taskId} waits on ${depName}, which isn't a task on this board (deleted, or a wrong id), so it will never finish. `
      + `If nothing is left to wait for, clear the row's dep. ${retry}`,
      { status: 'missing' },
    );
  }
  const live = deriveLeaseState(row, now) === 'held' && row.claimedBy;
  const holder = live ? await claimHolder(String(row.claimedBy)) : null;
  const until = live && row.claimExpiresAt ? ` until ${new Date(row.claimExpiresAt).toISOString()}` : '';
  const state = holder
    ? `claimed by ${shownName(holder.displayName)}${until}`
    : `${row.status === 'claimed' ? 'claimed, but nobody holds a live lease on it' : row.status}${row.assignee ? ` (assigned to ${shownName(row.assignee)})` : ''}`;
  const key = rowKey(podId, taskId);
  const stuck = (await stuckDependencies(new Map([[key, dependency]]))).get(key);
  const cycle = stuck?.cycle;
  let next = `Take other work; if ${taskId} is assigned to you, you're woken when ${row.taskId} is done.`;
  if (cycle) {
    next = 'That is a loop of tasks that wait on each other, so none can finish first: clear the dep on the one that should start.';
  } else if (stuck?.at) {
    next = `${row.taskId} can't finish either, because ${stuck.at} waits on ${stuck.why === 'loop' ? 'a loop of tasks that wait on each other' : "a task that isn't on this board"}: `
      + `clear the dep on ${stuck.at}, or on ${taskId} if it doesn't need ${row.taskId}.`;
  }
  return answer(
    `${taskId} waits on ${row.taskId} ${quotedTitle(row.title)}, which is ${state}. ${next} ${retry}`,
    {
      title: row.title,
      status: row.status,
      assignee: row.assignee || null,
      holder,
      claimExpiresAt: live ? row.claimExpiresAt || null : null,
      ...(cycle ? { cycle: true } : {}),
      ...(stuck?.at && !cycle ? { stuckAt: stuck.at } : {}),
    },
  );
};

const CLAIM_ROW_FIELDS = `status claimedBy claimedAt claimExpiresAt settledByUserId lastHolderUserId assignee dep depMockOk ${CLAIM_NUMBER_FIELDS}`;
type ClaimRow = ClaimNumberRow & {
  status?: string; claimedBy?: string; claimedAt?: Date | null; claimExpiresAt?: Date | null;
  settledByUserId?: string | null; lastHolderUserId?: string | null; assignee?: string | null;
  dep?: string | null; depMockOk?: boolean;
};

/**
 * The claim: the membership write check, the dependency check (F822), the CAS, and what a claim tells the
 * room. The route and the native runtime's `commonly_claim_task` both call it,
 * so a hosted agent claims by exactly the rules a seat does (TASK-340). The
 * freshness hold stays in the route: it reads a CAP caller's read cursor, which
 * a hosted agent does not keep, since its turn is handed the pod's recent messages.
 */
const claimTaskAs = async (
  givenPodId: string,
  taskId: string,
  claimant: TaskClaimant,
  { ignoreDependency = false, attempt = 1, ...numbers }: { ignoreDependency?: boolean; attempt?: number } & ClaimNumberAsk = {},
): Promise<TaskClaimResult> => {
  const access = await requireTaskWriter(null, givenPodId, taskId, claimant.userId);
  if (access.error) return { status: access.status || 500, body: { error: access.error } };
  // The id as stored. The one in a URL may be in uppercase hex, and everything
  // below compares it as text or names a socket room with it.
  const podId = givenPodId.toLowerCase();
  const { userId, claimedBy, author } = claimant;
  // The pod sees who let an outside agent in (F127).
  const claimedByText = access.outside
    ? `Claimed by ${author} (assigned by ${access.outside.grantedByName}, from outside this pod)`
    : `Claimed by ${author}`;
    const claimDeliveries = await deliveriesHeldForClaim(claimant.notifyAs, podId);
    const now = new Date();
    const key = { podId: mongoose.Types.ObjectId.createFromHexString(podId), taskId };
    // F841: a person started the row. The agent it is assigned to takes it over, and
    // so does one outside the pod that was handed it. A person who starts a task that
    // is theirs or nobody's keeps it.
    const mayTakeStarted = async (existing: ClaimRow): Promise<boolean> => (
      Boolean(access.outside) || isAssignedTo(podId, existing.assignee, await seatOf(userId))
    );
    const cannotClaim = async (existing: ClaimRow): Promise<TaskClaimResult> => {
      if (existing.status === 'done') {
        // A person, or the agent that finished it, isn't behind and may reopen it.
        const known = !claimant.notifyAs.isAgent || settledByCaller(userId, claimedBy, existing);
        return {
          status: 409,
          body: known
            ? { error: `${taskId} is already done. To do it again, reopen it first, then claim it.`, code: 'task_settled', status: 'done' }
            : await settledAnswer(podId, taskId, existing),
        };
      }
      // Name the live holder AND when the lease frees — a loser standing
      // down should know when racing again is legitimate (D3: informed, not
      // blind).
      const started = claimant.notifyAs.isAgent && existing.status === 'claimed' && !existing.claimedBy
        ? await startedAnswer(taskId, existing) : null;
      return {
        status: 409,
        body: {
          error: 'Task already claimed',
          ...started,
          claimedBy: existing.claimedBy,
          status: existing.status,
          claimExpiresAt: existing.claimExpiresAt || null,
          ...(existing.claimedBy ? { holder: await claimHolder(existing.claimedBy) } : {}),
        },
      };
    };
    // F822: an agent doesn't start a row that waits on another one unless it
    // says so. A person is never stopped, and neither is the holder claiming
    // its own row again: that work has started. Either way the row records it.
    const row = await Task.findOne(key).select(CLAIM_ROW_FIELDS).lean() as ClaimRow | null;
    if (!row) return { status: 404, body: { error: 'Task not found' } };
    const continuing = row.status === 'claimed' && row.claimedBy === claimedBy;
    const isHeld = (of: ClaimRow): boolean => of.claimedBy === claimedBy && deriveLeaseState(of, now) === 'held';
    const held = isHeld(row);
    // F848: whether this claim renews a live one or takes over from another copy.
    const next = nextClaim(row, userId, held, numbers);
    if ('refused' in next) {
      return { status: 409, body: await claimNumberAnswer(taskId, row, { userId, claimKey: claimedBy }, next.refused) };
    }
    const dependency = continuing ? undefined : (await unfinishedDependencies([{ ...row, ...key }])).get(rowKey(podId, taskId));
    if (dependency && claimant.notifyAs.isAgent && !ignoreDependency) {
      // A row nobody could take right now answers as it always has.
      const startedByPerson = row.status === 'claimed' && !row.claimedBy;
      if (row.status === 'done' || liveLeaseHolder(row, now, claimedBy)
        || (startedByPerson && !await mayTakeStarted(row))) return cannotClaim(row);
      return { status: 409, body: await dependencyRefusal(podId, taskId, dependency, Boolean(access.outside), now) };
    }
    const claimText = dependency ? `${claimedByText}, before ${dependencyName(dependency)} was finished` : claimedByText;
    const grantScope = {
      ...outsideOnly(access, userId),
      // The decision above was made on these values, so the write is too. A dep
      // set or changed while this claim was in flight decides again below.
      dep: row.dep ?? null,
      depMockOk: row.depMockOk ? true : { $ne: true },
      claimNumber: row.claimNumber ?? null,
      claimNumbered: row.claimNumbered ?? null,
      claimEnded: row.claimEnded ?? null,
      // The copy that has it may renew a claim that had run out when this was decided.
      ...(held ? {} : { $nor: [{ status: 'claimed', claimedBy, claimExpiresAt: { $gte: now } }] }),
      ...(next.keeps || (continuing && row.dep) ? { status: 'claimed', claimedBy } : {}),
    };
    // Classify the current holder only after this claim's CAS wins:
    // a same-holder continuation (renewal, or re-take after the holder's own
    // lapse) is no news to the room and must not fan out (the redundant wakes
    // burned a model turn per seat per renewal and filled a pod with seats
    // narrating why they won't act — measured 2026-08-25, 4 wakes in one
    // session for one task). The revision CAS binds the ownership snapshot to
    // this successful write, even if an assignee PATCH raced the claim.
    // `rescueDeferrals` and `lapsedFrom` reset on every claim (#1080 part 2/3).
    // The deferral budget is per-lease, not per-task: a seat that renews
    // normally must never inherit a predecessor's spent budget, or the third
    // holder of a hot task gets rescued on its first lapse.
    const update = { $set: { status: 'claimed', claimedBy, claimedByUserId: userId || null, claimedAt: now, claimExpiresAt: new Date(now.getTime() + TASK_CLAIM_LEASE_MS), claimDeliveries: claimDeliveries || [], ...(continuing ? {} : { claimedOverDep: dependency?.taskId || null }), rescueDeferrals: 0, lapsedFrom: null, lastHolderUserId: userId || null, ...next.set }, $push: { updates: { text: claimText, author, authorId: userId || null, createdAt: now } } };
    const claimed = ($set: Record<string, unknown> = update.$set) => (before: TaskBefore) => ({
      ...update,
      $set: { ...$set, claimCopies: copiesAfterClaim(before.claimCopies, { copy: numbers.copy, by: userId, number: next.set.claimNumber }) },
    });
    // The primary CAS stamps authenticated ownership. Five ways to win: the task is unclaimed; the caller already
    // holds it (renewal); the holder's lease lapsed; the claim predates
    // leases entirely (claimExpiresAt null) and is older than one lease; or
    // this named task is blocked. Legacy claims get their effective expiry
    // derived from claimedAt, so no migration and no instant steal of work
    // someone claimed minutes ago.
    //
    // Same-holder continuation: the seat that already held (or just lapsed
    // from) this task re-claimed it. The board UI still updates (socket emit
    // below); the room is NOT woken — a lease timestamp is not an event.
    // A fresh claim and a takeover both still fan out.
    const options = {
      owes: (before: { claimedBy?: string | null; lapsedFrom?: string | null }) => (
        before.claimedBy === claimedBy || before.lapsedFrom === claimedBy
          ? null : oweWake('updated', claimant.notifyAs, before)
      ),
    };
    let result = null;
    if (!claimDeliveries) {
      // F820: the agent's deliveries couldn't be read. A holder claiming again
      // on a live lease keeps the ones it is bound to, or its running turn would
      // stop renewing. This write checks that it is one. Any other claim goes
      // on below, and clears them.
      const { claimDeliveries: _unread, ...keepingBound } = update.$set;
      result = await updateTaskWithRevisionSnapshot({
        podId: mongoose.Types.ObjectId.createFromHexString(podId),
        taskId,
        ...grantScope,
        status: 'claimed',
        claimedBy,
        claimedByUserId: userId,
        $expr: { $gte: ['$claimExpiresAt', '$$NOW'] },
      }, claimed(keepingBound), options);
    }
    result = result || await updateTaskWithRevisionSnapshot({
      podId: mongoose.Types.ObjectId.createFromHexString(podId),
      taskId,
      ...grantScope,
      // A blocked row is deliberately resumable only when a seat names its
      // task id. Do not add it to claimableConditions: that predicate also
      // drives the discovery query, where a parked dependency is not work a
      // peer may pick up speculatively.
      $or: [
        ...claimableConditions(now),
        { status: 'claimed', claimedBy, $or: [
          { claimedByUserId: userId },
          // Legacy runtime-bearer claims already used this immutable ID.
          { claimedByUserId: null, claimedBy: userId },
        ] },
        { status: 'blocked' },
      ],
    }, claimed(), options);
    if (!result && claimedBy !== userId) {
      // Preserve name-only legacy renewal, but never promote a display key to
      // authenticated grant authority. A fresh claim after release/expiry does.
      result = await updateTaskWithRevisionSnapshot({
        podId: mongoose.Types.ObjectId.createFromHexString(podId), taskId, ...grantScope,
        status: 'claimed', claimedBy, claimedByUserId: null,
      }, claimed({ ...update.$set, claimedByUserId: null }), options);
    }
    if (!result) {
      // A person pressed Start, so the row is claimed and no agent holds it. Who may
      // take it over is `mayTakeStarted`.
      const started = { ...key, status: 'claimed', claimedBy: null };
      const startedRow = await Task.findOne(started).select(CLAIM_ROW_FIELDS).lean() as ClaimRow | null;
      if (startedRow && await mayTakeStarted(startedRow)) {
        // An outside agent takes it on its grant (`grantScope`), whoever it is assigned to.
        const decidedOn = access.outside ? {} : { assignee: startedRow.assignee ?? null };
        result = await updateTaskWithRevisionSnapshot({ ...started, ...grantScope, ...decidedOn }, claimed(), options);
      }
    }
    if (!result) {
      const existing = await Task.findOne(key).select(CLAIM_ROW_FIELDS).lean() as ClaimRow | null;
      if (!existing) return { status: 404, body: { error: 'Task not found' } };
      const decidedOnOldRow = (existing.dep ?? null) !== (row.dep ?? null)
        || Boolean(existing.depMockOk) !== Boolean(row.depMockOk)
        || (existing.claimNumber ?? null) !== (row.claimNumber ?? null) || Boolean(existing.claimEnded) !== Boolean(row.claimEnded)
        || Boolean(existing.claimNumbered) !== Boolean(row.claimNumbered) || isHeld(existing) !== held
        || (continuing && Boolean(row.dep) && !(existing.status === 'claimed' && existing.claimedBy === claimedBy));
      if (decidedOnOldRow && attempt < 3) {
        return claimTaskAs(podId, taskId, claimant, { ignoreDependency, ...numbers, attempt: attempt + 1 });
      }
      return cannotClaim(existing);
    }
    const { task, previous: preClaim, owed } = result;
    emitTaskUpdated(podId, task, 'updated');
    recordTaskTransition({
      podId,
      task,
      from: preClaim?.status,
      to: 'claimed',
      at: now,
      actor: claimant.recordAs,
      leaseUntil: task.claimExpiresAt,
      renewal: preClaim?.status === 'claimed' && preClaim.claimedBy === claimedBy,
    });
    let wakes: Promise<unknown> | undefined;
    if (owed) {
      wakes = sendNow(podId, task, owed);
      const { actorUser } = claimant;
      const actorName = actorUser?.isBot
        ? resolveAgentDisplayLabel(actorUser, author)
        : actorUser?.username || author;
      // The claim CAS has committed. This quiet timeline projection is
      // best-effort and never changes the claim's HTTP result.
      void emitSystemActionLine({
        podId: String(podId),
        actorUserId: String(userId),
        actorName,
        actorUsername: actorUser?.username || author,
        actorAvatarUrl: actorUser?.profilePicture || null,
        actorIsBot: !!actorUser?.isBot,
        action: 'task-claimed',
        taskId: String(task.taskId || taskId),
      }).catch((error: Error) => console.warn('[tasks] system action line failed:', error.message));
    }
    return { status: 200, task, wakes };
};

router.post('/:podId/:taskId/claim', rateLimit({
  windowMs: 60_000,
  // Higher than task-create's 20: a claimant renews by re-claiming, and a
  // busy agent can be racing several tasks in a minute. Still low enough
  // that a runaway loop hits the wall inside one lease window.
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: taskWriteRateLimitKey,
  handler: (_req: Request, res: Response) => res.status(429).json({ error: 'rate limit exceeded: 30 task claims per 60s' }),
}), auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId, taskId } = req.params || {};
    const userId = req.userId || req.user?._id || req.agentUser?._id;
    // Checked here as well as in claimTaskAs: the freshness hold below answers
    // with previews of pod messages, so membership must gate it first. An
    // outside assignee (F127) skips the hold, since it may not read the pod.
    const access = await requireTaskWriter(req, podId || '', taskId || '', userId);
    if (access.error) return res.status(access.status || 500).json({ error: access.error });
    const { claimNumber, invalid } = sentClaimNumber(req);
    if (invalid) return res.status(400).json(invalid);
    if (actorOf(req).isAgent && !access.outside && req.body?.continueAnyway !== true) {
      const hold = await AgentSendFreshness.unseenMessages(userId, podId);
      if (hold) return res.status(409).json(hold);
    }
    const result = await claimTaskAs(podId || '', taskId || '', await claimantOf(req), {
      ignoreDependency: req.body?.ignoreDependency === true,
      claimNumbers: req.body?.claimNumbers === true,
      claimNumber,
      copy: copyOf(req.header?.(COPY_HEADER)),
    });
    if ('body' in result) return res.status(result.status).json(result.body);
    return res.json({ task: await writeRow(req, access, result.task), ...await heldFrom(req, result.wakes) });
  } catch (err) {
    if (podClosedReply(res, err)) return undefined;
    console.error('POST /tasks/claim error:', err);
    return res.status(500).json({ error: 'Failed to claim task' });
  }
});

// ADR-012 §4: the task-completed trigger, fired by every close path (`complete`, and a
// PATCH to `done`), so a row closed either way reaches the same downstream. Fire-and-forget;
// only writes when the assignee is a recognized agent member of the pod.
const dispatchTaskCompleted = (podId: unknown, task: unknown, prUrl?: string | null): void => {
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const triggers = require('../services/systemExchangeTriggers') as {
      recordTaskCompleted: (a: {
        podId: string;
        assignee?: string | null;
        taskTitle: string;
        prUrlOrStatus?: string | null;
      }) => Promise<void>;
    };
    const taskWithFields = task as { title?: string; assignee?: string | null; prUrl?: string | null };
    void triggers.recordTaskCompleted({
      podId: String(podId),
      assignee: taskWithFields.assignee ?? null,
      taskTitle: taskWithFields.title || '',
      prUrlOrStatus: prUrl || taskWithFields.prUrl || null,
    });
  } catch (triggerErr) {
    console.warn('[system-exchange] task-completed dispatch failed:', (triggerErr as Error).message);
  }
};

router.post('/:podId/:taskId/complete', taskWriteRateLimit(30), auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId, taskId } = req.params || {};
    const userId = req.userId || req.user?._id || req.agentUser?._id;
    const { prUrl, notes } = (req.body || {}) as { prUrl?: string; notes?: string };
    const author = await resolveAuthor(req);
    const access = await requireTaskWriter(req, podId || '', taskId || '', userId);
    if (access.error) return res.status(access.status || 500).json({ error: access.error });
    if (access.outside && notes !== undefined) {
      return res.status(403).json({ error: 'An agent outside this pod may change only the status of its row', code: 'outside_assignee_status_only' });
    }
    const { claimNumber, invalid } = sentClaimNumber(req);
    if (invalid) return res.status(400).json(invalid);
    // AX entry 61 (2026-09-19): the write below filters on `status` alone, so this
    // route reported `done` through a peer's live lease. A seat must stand down; a
    // person never is. TASK-669: the row's creator may close over a live claim, and
    // the close names the claim it overrode.
    const lease = await leaseCheckForWrite(podId || '', taskId || '', req, userId, { creatorOverride: true });
    if (lease.refusal) return res.status(409).json(lease.refusal);
    // F841: the same conditions go into the write below.
    const mayFinish = await finishConditions(req, { podId: podId || '', taskId: taskId || '' }, userId);
    // F848: and so do these.
    const numbered = numberConditions(req, userId, claimNumber, { asHolder: true });
    const superseded = () => numberRefusal(podId || '', taskId || '', req, userId, claimNumber, numbered);
    const outrun = await superseded();
    if (outrun) return res.status(409).json(outrun);
    const unlinked = await unlinkedRefusal(podId || '', taskId || '', mayFinish);
    if (unlinked) return res.status(409).json(unlinked);
    const overNote = lease.overridesHolder ? ` (overrode ${lease.overridesHolder}'s live claim)` : '';
    const updateText = `${prUrl ? `Completed by ${author} · PR: ${prUrl}` : `Completed by ${author}`}${overNote}`;
    const now = new Date();
    // F843: the row's `notes` are the request. What a finish sends as `notes` is the result.
    const update = { $inc: { grantEpoch: 1 }, $set: { status: 'done', settledByUserId: userId?.toString() || null, claimedByUserId: null, claimEnded: true, completedAt: now, ...(prUrl && { prUrl }), ...(notes && { result: notes }) }, $push: { updates: { text: updateText, author, authorId: userId?.toString() || null, createdAt: now } } };
    const owed = oweWake('updated', actorOf(req), { status: 'claimed' });
    const task = await updateTaskWithRevision({
      podId: mongoose.Types.ObjectId.createFromHexString(podId || ''),
      taskId,
      ...outsideOnly(access, userId),
      status: { $in: ['claimed', 'pending'] },
      ...writableLeaseCondition(req, userId, now, { creatorOverride: true }),
      ...(mayFinish.length + numbered.length > 0 ? { $and: [...mayFinish, ...numbered] } : {}),
    }, update, { owes: owed }) as { podId?: unknown; taskId?: string; status?: string; grantEpoch?: number; updates?: unknown[] } | null;
    if (!task) {
      const racedLease = await leaseCheckForWrite(podId || '', taskId || '', req, userId, { creatorOverride: true });
      if (racedLease.refusal) return res.status(409).json(racedLease.refusal);
      const racedNumber = await superseded();
      if (racedNumber) return res.status(409).json(racedNumber);
      const racedLink = await unlinkedRefusal(podId || '', taskId || '', mayFinish);
      if (racedLink) return res.status(409).json(racedLink);
      const existing = await Task.findOne({ podId: mongoose.Types.ObjectId.createFromHexString(podId || ''), taskId }).lean() as SettledRow | null;
      if (!existing) return res.status(404).json({ error: 'Task not found' });
      // F838: an agent that is late hears who settled the row, and to stop.
      if (isSeatCaller(req) && SETTLED_STATUSES.includes(String(existing.status))
        && !settledByCaller(userId, resolveAgentInstanceId(req) || String(userId), existing)) {
        return res.status(409).json(await settledAnswer(podId || '', taskId || '', existing));
      }
      const error = existing.status === 'done'
        ? 'Task is already done'
        : existing.status === 'blocked'
          ? 'Task is blocked; claim it first to resume work before completing it'
          : `Task cannot be completed from status '${existing.status || 'unknown'}'`;
      return res.status(409).json({ error, status: existing.status });
    }
    dispatchTaskCompleted(podId, task, prUrl);
    // A done task needs no human: close its outstanding handoff cards. The
    // PATCH gate already does this on a status change; this route wrote
    // `done` without it, and 11 of 12 open handoffs on 2026-09-19 pointed at
    // tasks completed here.
    // task.done is queued before the close hook's grant.revoked (ADR-033 §4).
    recordTaskTransition({ podId, task, from: null, to: 'done', at: now, doneBy: userId });
    await onTaskClosed(task);
    await resolveTaskAttention(task);
    emitTaskUpdated(podId, task, 'updated');
    const wakes = sendNow(podId, task, owed);
    return res.json({ task: await writeRow(req, access, task), ...await heldFrom(req, wakes) });
  } catch (err) {
    if (podClosedReply(res, err)) return undefined;
    console.error('POST /tasks/complete error:', err);
    return res.status(500).json({ error: 'Failed to complete task' });
  }
});

// Following is a self-service digest subscription, never task ownership.
router.post('/:podId/:taskId/watch', taskWriteRateLimit(60), auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId, taskId } = req.params || {};
    const userId = req.userId || req.user?._id || req.agentUser?._id;
    const { following } = req.body || {};
    if (typeof following !== 'boolean') return res.status(400).json({ error: 'following must be a boolean' });
    const access = await requirePodMember(podId || '', userId, { memberOnly: true });
    if (access.error) return res.status(access.status || 500).json({ error: access.error });
    const task = await saveTask(
      { podId: mongoose.Types.ObjectId.createFromHexString(podId || ''), taskId },
      following ? { $addToSet: { watchers: userId } } : { $pull: { watchers: userId } },
      { returnDocument: 'after', timestamps: false, lean: true },
    );
    if (!task) return res.status(404).json({ error: 'Task not found' });
    // Socket readers see the new follower count. No AgentEvent, attention item,
    // task revision or ownership wake is produced by a subscription change.
    emitTaskUpdated(podId, task, 'updated');
    return res.json({ task: await writeRow(req, access, task) });
  } catch (error) {
    console.error('POST /tasks/watch error:', error);
    return res.status(500).json({ error: 'Failed to update task subscription' });
  }
});

router.post('/:podId/:taskId/updates', taskWriteRateLimit(60), auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId, taskId } = req.params || {};
    const userId = req.userId || req.user?._id || req.agentUser?._id;
    const { text, priority } = (req.body || {}) as { text?: string; priority?: unknown };
    if (priority !== undefined && !isTaskPriority(priority)) {
      return res.status(400).json({ error: 'priority must be P0, P1, P2 or P3' });
    }
    if (!text?.trim()) return res.status(400).json({ error: 'text is required' });
    const access = await requireTaskWriter(req, podId || '', taskId || '', userId);
    if (access.error) return res.status(access.status || 500).json({ error: access.error });
    // An outside assignee may note progress, not reprioritise the row (F127).
    if (access.outside && priority !== undefined) {
      return res.status(403).json({ error: 'An agent outside this pod may change only the status of its row', code: 'outside_assignee_status_only' });
    }
    const { claimNumber, invalid } = sentClaimNumber(req);
    if (invalid) return res.status(400).json(invalid);
    if (actorOf(req).isAgent && !access.outside && req.body?.continueAnyway !== true) {
      const hold = await AgentSendFreshness.unseenMessages(userId, podId);
      if (hold) return res.status(409).json(hold);
    }
    if (priority !== undefined) {
      // Not creator-overridable: a priority change is a PATCH field, and the
      // override is recorded there (TASK-669).
      const refusal = (await leaseCheckForWrite(podId || '', taskId || '', req, userId)).refusal;
      if (refusal) return res.status(409).json(refusal);
    }
    const priorityUpdate = priority === undefined ? {} : { priority };
    const settledConditions = await settledRowConditions(
      req, { podId: podId || '', taskId: taskId || '' }, userId, priorityUpdate,
    );
    const settled = await settledRefusal(podId || '', taskId || '', settledConditions, priorityUpdate);
    if (settled) return res.status(409).json(settled);
    const author = await resolveAuthor(req);
    const now = new Date();
    const note = { updates: { text: text.trim(), author, authorId: userId?.toString() || null, createdAt: now } };
    const podFilter = mongoose.Types.ObjectId.createFromHexString(podId || '');
    const grantScope = outsideOnly(access, userId);

    // #1080 part 1 (fable's ruling; @sprint-impl's shape): renewal derives
    // from WORK. A progress note is the signal a working holder naturally
    // produces, and the lease ignored it — @sprint-review measured exactly
    // that on TASK-015, where a 09:27:30 rebase note did not stop a 09:51:11
    // lapse. So a note from the holder renews; a note from anyone else does
    // not, or any passing peer could keep a dead seat's claim alive forever.
    //
    // Holder-match is evaluated SERVER-SIDE, in the filter, never from a
    // snapshot — same rule the rescue CAS follows. Two attempts rather than
    // one conditional write: the renewing form first, the note-only form as
    // fallback. The note lands either way; only the lease extension is gated.
    const claimKey = resolveAgentInstanceId(req) || userId?.toString() || '';
    // F848: only the copy that has the claim renews it. The note is kept whoever sends it.
    const numbered = numberConditions(req, userId, claimNumber, { asHolder: true });
    const asHolder = numbered.length > 0 ? { $and: numbered } : {};
    // Only one of the writes below lands.
    const owed = oweWake('updated', actorOf(req));
    let task = claimKey
      ? await updateTaskWithRevision(
        { podId: podFilter, taskId, ...grantScope, status: 'claimed', claimedBy: claimKey, ...asHolder },
        // `rescueDeferrals: 0` alongside the lease. Found by @sprint-review
        // (pod 56544) after #1082 shipped: the note-renewal wrote only
        // `claimExpiresAt`, so a holder who renews by posting progress —
        // the natural habit, since you write updates anyway — extended the
        // lease indefinitely while the deferral budget ticked down and never
        // came back. Three lapses later the kernel rescues them for doing
        // exactly what its own cue told them to do ("Renew by posting a task
        // update or re-claiming", offered as equivalent choices).
        //
        // Part 1 (renewal-from-work) and part 2 (the deferral budget) shipped
        // in one PR and were never composed. A renewal is evidence of liveness
        // however it arrives; the budget exists to bound SILENCE, and a note
        // is the opposite of silence. Observed live on TASK-025: note at
        // 04:35:54 moved claimExpiresAt to 05:05:54 with rescueDeferrals stuck
        // at 1.
        { $set: { ...priorityUpdate, claimExpiresAt: new Date(now.getTime() + TASK_CLAIM_LEASE_MS), rescueDeferrals: 0 }, $push: note },
        { owes: owed },
      )
      : null;
    let leaseRenewed = Boolean(task);

    // Second attempt: the row was already swept back to `pending` before the
    // note arrived. The renewing filter above requires `status: 'claimed'`, so
    // it misses — and the note-only fallback below then returns 200 with no
    // lease, leaving the caller believing it renewed when it did not.
    //
    // That is not a hypothetical. The deferral warning tells the holder "post a
    // task update or re-claim — either renews the lease", and delivery latency
    // means the warning routinely ARRIVES after the sweep it was warning about.
    // Observed on TASK-029, 2026-08-22: warning written 12:24 (2 deferrals
    // left), row swept to pending 12:54, note posted 12:56 landed with
    // status still `pending` and claimedBy null. The seat only noticed because
    // it read the response body.
    //
    // `lapsedFrom` names the seat the sweep took it from, so this restores the
    // claim to its former holder and NOBODY else. If a peer claimed the row in
    // between, status is `claimed` with their id and both filters miss — the
    // race is won by the peer, which is the whole point of returning it to the
    // board. This makes the cue's two options actually equivalent.
    // `lapsedFrom` is POLYMORPHIC by design and must be matched as such. The
    // sweep writes `provenance = holder?.label || fallbackProvenance`, where
    // `label` resolves claimant-first (`holder?.username || (!isObjectId ?
    // claimedBy : null) || assignee || claimedBy`). So the field can hold a
    // bot USERNAME, an assignee NAME (fallback when an ObjectId claimant
    // cannot be resolved), or a User ObjectId string.
    //
    // The first version of this matched `lapsedFrom: claimKey` — one shape —
    // and claimKey is the ObjectId for MCP-authenticated agents. Verified live
    // on TASK-029: lapsedFrom was "pod-architect" (the username) while
    // claimedBy had been "6a693bfb…", so the restore never fired and the
    // response honestly reported leaseRenewed:false. Dead code in the common
    // case, and it only had a test because the fixture set lapsedFrom to the
    // same value the test passed as the caller.
    //
    // Same name-vs-id trap as `assignee` (a name) versus `claimedBy` (an id):
    // two string fields in one document whose value spaces never overlap.
    // THREE sources, matched to what can actually be written. `lapsedFrom`
    // has exactly one value-writer — kernelWorkSweepService.rescueLapsed,
    // `lapsedFrom: provenance`, where
    //   label      = holder?.username || (!isObjectId ? claimedBy : null) || assignee || claimedBy
    //   fallback   = (claimedBy && !isObjectId) ? claimedBy : (t.assignee || t.claimedBy)
    //   provenance = holder?.label || fallback
    // so the reachable value space is {username, claimedBy, assignee}, and
    // nothing else can ever land in the column.
    //
    // Two terms have been removed for being unreachable against that space.
    // `resolveAgentInstanceId(req)` because `claimKey` above already IS it
    // when it exists and is filtered out when it does not
    // (@sprint-review 57050). And `botMetadata.agentName`, which no writer
    // ever produces — worth being glad about rather than merely tidy, since
    // for OpenClaw seats that value is the literal string 'openclaw' for
    // EVERY instance. Had it been reachable, one openclaw agent could have
    // restored another's lapsed row.
    //
    // WHAT THIS FIX SPENDS, named because it is now a precondition rather
    // than an observation (@sprint-review 57051). Matching one shape could
    // only ever MISS. A `$in` across three can MISMATCH: two of the three
    // reachable values are free strings, so a caller whose `username` equals
    // the `assignee` string on someone else's lapsed row would restore it.
    // Narrow — it needs a real collision between a username and an assignee
    // in the same pod — and it is a new failure direction, not a smaller one.
    // The next widening should know it is buying reach with precision.
    //
    // BOTH request shapes, and only the username from each. `agentRuntimeAuth`
    // assigns `req.agentUser` and never `req.user` (the standing CLAUDE.md
    // rule), so on every MCP-authenticated call — which is every seat that
    // touches this endpoint — the human term above is undefined and the list
    // collected the ObjectId alone: exactly the pre-widening state, which is
    // why TASK-029 read `leaseRenewed: false` on both sides of #1124.
    //
    // Deliberately NOT `agentUser.botMetadata.agentName` or `.instanceId`,
    // though both are now in reach. The value-space argument above rules them
    // out unchanged: no writer produces either, and `agentName` is the literal
    // string 'openclaw' for every OpenClaw seat, so making it matchable would
    // let one agent restore another's lapsed row. The agent path gets the
    // same single term the human path gets.
    //
    // One exception, and it is the BOARD NAME, not either raw field (F45). The
    // board stores an agent assignee by its board name (the instanceId, or the
    // agentName when the instance is "default"), and when an ObjectId claimant
    // cannot be resolved to a User row, the sweep falls back to writing the
    // assignee into lapsedFrom (legacy rows can also carry an assignee board
    // name in lapsedFrom). For openclaw/nova that is `nova`, which is neither
    // its id nor its username, so those lapsed rows would not restore without
    // it. The board name is what the assigned-task wake already matches, so
    // this restores to the seat the board treats as assigned and no other. A
    // shared agentName like 'openclaw' is still unmatchable for any
    // non-default seat.
    const identities = [
      claimKey,
      userId?.toString(),
      req.user?.username,
      req.agentUser?.username,
      // Read only when a restore is possible: it can cost a lookup.
      task ? undefined : await callerBoardName(req, userId),
    ].filter((v): v is string => typeof v === 'string' && v.length > 0);

    // F841: a claim leaves its holder's id in `lastHolderUserId`, so a row that has one
    // is matched by the id and nothing else: its assignee may be somebody else. Every
    // name above is for a row swept before that field existed. A null `lapsedFrom` is a
    // row given back on purpose, which a note must not undo.
    // F822: a note takes it back only while nothing it waits on is unfinished. The
    // note lands either way; a claim is refused or overridden on its own route.
    const lapsed = {
      podId: podFilter,
      taskId,
      ...grantScope,
      status: 'pending',
      $or: [
        { lastHolderUserId: String(userId), lapsedFrom: { $ne: null } },
        { lastHolderUserId: null, lapsedFrom: { $in: identities } },
      ],
      // The claim goes on, with the number it had: nobody has claimed the row since.
      // One that has ended doesn't, or a note would undo a handover.
      claimEnded: { $ne: true },
      ...asHolder,
    };
    const mine = !task && identities.length
      ? await Task.findOne(lapsed).select('podId taskId dep depMockOk authorship.lapsedBy').lean() as unknown as (WaitingRow & Pick<ITask, 'authorship'>) | null
      : null;
    const waitsFor = mine ? [...(await unfinishedDependencies([mine])).values()][0] : undefined;
    if (mine && !waitsFor) {
      task = await updateTaskWithRevision(
        // The dep that was checked, as in claimTaskAs.
        { ...lapsed, dep: mine.dep ?? null, depMockOk: mine.depMockOk ? true : { $ne: true } },
        {
          $set: {
            ...priorityUpdate,
            status: 'claimed',
            claimedBy: claimKey,
            // Legacy restoration matches display provenance, not an authenticated holder.
            claimedByUserId: null,
            'authorship.lapsedBy': mine.authorship?.lapsedBy === userId?.toString() ? userId?.toString() : null,
            claimedAt: now,
            claimExpiresAt: new Date(now.getTime() + TASK_CLAIM_LEASE_MS),
            rescueDeferrals: 0,
            lapsedFrom: null,
            claimedOverDep: null,
            lastHolderUserId: String(userId),
          },
          $push: note,
        },
        { owes: owed },
      );
      leaseRenewed = Boolean(task);
      // A note that restores a lapsed claim is a claim, and the record says so.
      if (task) {
        recordTaskTransition({
          podId,
          task,
          from: 'pending',
          to: 'claimed',
          at: now,
          actor: requestActor(req),
          leaseUntil: task.claimExpiresAt,
        });
      }
    }

    // A number that is sent is checked for the priority too.
    const forPriority = priority === undefined || claimNumber === undefined ? [] : numbered;
    if (!task) {
      const conditions = [...settledConditions, ...forPriority];
      task = await updateTaskWithRevision({
        podId: podFilter,
        taskId,
        ...grantScope,
        ...(priority === undefined ? {} : writableLeaseCondition(req, userId, now)),
        ...(conditions.length > 0 ? { $and: conditions } : {}),
      },
        { $set: priorityUpdate, $push: note }, { owes: owed });
    }
    const superseded = () => numberRefusal(podId || '', taskId || '', req, userId, claimNumber, numbered);
    const priorityLeft = !task && forPriority.length > 0 && Boolean(await superseded());
    if (priorityLeft) task = await updateTaskWithRevision({ podId: podFilter, taskId, ...grantScope }, { $push: note }, { owes: owed });
    if (!task) {
      const racedSettled = await settledRefusal(podId || '', taskId || '', settledConditions, priorityUpdate);
      if (racedSettled) return res.status(409).json(racedSettled);
      const existing = await Task.findOne({ podId: podFilter, taskId }).select('_id').lean();
      return existing
        ? res.status(409).json({ error: 'Task changed concurrently; retry' })
        : res.status(404).json({ error: 'Task not found' });
    }
    await recordTaskAttention(task);
    emitTaskUpdated(podId, task, 'updated');
    const wakes = sendNow(podId, task, owed);
    // Reported explicitly. A note that did not renew is a legitimate outcome
    // (a peer now holds the row, or you never did), but it must never be
    // indistinguishable from one that did — that silence is the whole bug.
    // F822: nor may a claim that didn't come back look like one that did. In
    // words, and first, because agents read past `leaseRenewed`.
    // The note is saved by now, so a failed read here costs only the details. And a
    // claim can have landed since the row was read.
    const refusal = waitsFor && String(task.status) === 'pending'
      ? await dependencyRefusal(podId || '', taskId || '', waitsFor, Boolean(access.outside), now).catch((err: Error) => {
        console.warn('POST /tasks/updates dependency details failed:', err.message);
        const depName = dependencyName(waitsFor);
        return {
          message: `${taskId} waits on ${depName}, which isn't finished. ${IGNORE_DEPENDENCY_HINT}`,
          dependency: { taskId: depName },
        };
      })
      : null;
    // F848: an agent that lost its claim hears it here too, or it would work on.
    const outrun = leaseRenewed ? null : await superseded().catch((err: Error) => {
      console.warn('POST /tasks/updates claim number check failed:', err.message);
      return null;
    });
    return res.json({
      ...(outrun ? {
        message: `Your note was saved, but ${outrun.error.replace(/^[AY]/, (first) => first.toLowerCase())}${
          priorityLeft ? ' The priority was left as it is.' : ''}`,
      } : {}),
      ...(refusal ? {
        message: `Your note was saved, but you don't hold ${taskId}: its lease lapsed and it went back to the board. ${refusal.message}`,
        dependency: refusal.dependency,
      } : {}),
      task: await writeRow(req, access, task),
      leaseRenewed,
      ...await heldFrom(req, wakes),
    });
  } catch (err) {
    if (podClosedReply(res, err)) return undefined;
    console.error('POST /tasks/updates error:', err);
    return res.status(500).json({ error: 'Failed to add update' });
  }
});

// Task.status vocabulary. findOneAndUpdate does NOT run the schema's enum
// validator, so this route is the only gate between a caller's status string
// and the DB — and agent callers routinely write the LLM-natural names
// (in_progress, completed). Unvalidated, those landed in Mongo and the board
// rendered the task in no column while still counting it in the header.
// Aliases are normalized (agents should not have to memorize our enum);
// anything else is a 400 that TEACHES the vocabulary instead of guessing.
const VALID_TASK_STATUSES = ['pending', 'claimed', 'done', 'blocked'];
const TASK_STATUS_ALIASES: Record<string, string> = {
  in_progress: 'claimed',
  'in-progress': 'claimed',
  inprogress: 'claimed',
  todo: 'pending',
  open: 'pending',
  completed: 'done',
  complete: 'done',
  finished: 'done',
};

router.patch('/:podId/:taskId', taskWriteRateLimit(60), auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId, taskId } = req.params || {};
    const userId = req.userId || req.user?._id || req.agentUser?._id;
    const allowed = ['title', 'priority', 'assignee', 'dep', 'depMockOk', 'parentTask', 'status', 'notes', 'prUrl'];
    const fieldUpdates: Record<string, unknown> = {};
    const body = (req.body || {}) as Record<string, unknown>;
    // F127: the grant has its own route, which checks who may be granted.
    if (body.outsideAssignee !== undefined && !actorOf(req).isAgent) {
      return res.status(400).json({ error: 'Set an outside assignee with PUT /:podId/:taskId/outside-assignee' });
    }
    // Access first, so an outside assignee's refusal never depends on which
    // field validation its body would have failed.
    const access = await requireTaskWriter(req, podId || '', taskId || '', userId);
    if (access.error) return res.status(access.status || 500).json({ error: access.error });
    // An outside assignee changes status only: it cannot rewrite the row or
    // hand the grant on (F127).
    if (access.outside && Object.keys(body).some((key) => !['status', 'reopenReason', 'claimNumber'].includes(key))) {
      return res.status(403).json({ error: 'An agent outside this pod may change only the status of its row', code: 'outside_assignee_status_only' });
    }
    const { claimNumber, invalid } = sentClaimNumber(req);
    if (invalid) return res.status(400).json(invalid);
    allowed.forEach((k) => { if (body[k] !== undefined) fieldUpdates[k] = body[k]; });
    const reopenReason = typeof body.reopenReason === 'string' ? body.reopenReason.replace(/\s+/g, ' ').trim() : '';
    if (body.reopenReason !== undefined && (!reopenReason || reopenReason.length > REOPEN_REASON_MAX)) {
      return res.status(400).json({ error: `reopenReason must say why, in at most ${REOPEN_REASON_MAX} characters` });
    }
    if (fieldUpdates.priority !== undefined && !isTaskPriority(fieldUpdates.priority)) {
      return res.status(400).json({ error: 'priority must be P0, P1, P2 or P3' });
    }
    // Unassign has two spellings and only one of them was reaching the DB. The
    // openclaw tool types `assignee` as a plain string and documents "empty string
    // to unassign", so a moltbot literally cannot send null; an MCP or HTTP caller
    // sends null. Stored as '', the row is neither null NOR missing, so theo's
    // classify-and-assign step — whose trigger is exactly "assignee is null/missing"
    // — skips it forever, and a rescued task lands in a lane no seat fetches. One
    // normalisation here beats teaching every caller which spelling this backend
    // happens to accept.
    if (typeof fieldUpdates.assignee === 'string' && fieldUpdates.assignee.trim() === '') {
      fieldUpdates.assignee = null;
    }
    if (fieldUpdates.title !== undefined) {
      if (typeof fieldUpdates.title !== 'string') return res.status(400).json({ error: 'title must be a string' });
      fieldUpdates.title = toSingleLineTitle(fieldUpdates.title);
      if (!fieldUpdates.title) return res.status(400).json({ error: 'title is required' });
    }
    if (typeof fieldUpdates.assignee === 'string') {
      const parsed = parseAssignee(fieldUpdates.assignee);
      if (parsed.error) return res.status(400).json({ error: parsed.error });
      fieldUpdates.assignee = parsed.value;
    }
    if (Object.keys(fieldUpdates).length === 0) return res.status(400).json({ error: 'No updatable fields provided' });
    if (fieldUpdates.status !== undefined) {
      const raw = String(fieldUpdates.status).trim().toLowerCase();
      const normalized = TASK_STATUS_ALIASES[raw] || raw;
      if (!VALID_TASK_STATUSES.includes(normalized)) {
        return res.status(400).json({
          error: `status must be one of ${VALID_TASK_STATUSES.join('|')} (got '${fieldUpdates.status}'). `
            + 'Aliases accepted: completed→done, todo→pending.',
        });
      }
      // A seat cannot PATCH a claim. A claim is a lease, and this route writes none for a
      // seat, so the row would sit `claimed` under a lease nobody renews. A person's Start
      // is still a PATCH: it writes no lease, and a row that an agent holds keeps the one it has.
      // Whether a Start should carry a lease is TASK-723.
      if (normalized === 'claimed' && isSeatCaller(req)) {
        return res.status(400).json({ error: "status 'claimed' takes a lease: claim the row with commonly_claim_task (POST /:podId/:taskId/claim)" });
      }
      fieldUpdates.status = normalized;
      if (normalized !== 'claimed') fieldUpdates.claimedByUserId = null;
      // Nobody holds a waiting row. A blocked or finished one still names who had it.
      if (normalized === 'pending') {
        Object.assign(fieldUpdates, { claimedBy: null, claimedAt: null, claimExpiresAt: null, rescueDeferrals: 0 });
      }
      // F848: blocking a row doesn't end its claim, so the holder can go on with it.
      if (normalized === 'pending' || normalized === 'done') fieldUpdates.claimEnded = true;
      if (SETTLED_STATUSES.includes(normalized)) fieldUpdates.settledByUserId = userId?.toString() || null;
      // F822: that claim is over. A done row keeps the record of how it was done.
      if (normalized !== 'done') fieldUpdates.claimedOverDep = null;
    }
    // Same guard as /complete. PATCH is the wider hole of the two: it is how the
    // board editor and the openclaw `commonly_update_task` retitle or reassign a
    // row. The note-append route above is deliberately NOT gated — a note on
    // someone else's row is the coordination a claim exists to enable, and posting
    // one is also how a holder renews. The row's creator may edit over a live claim
    // (TASK-669), and the edit names the claim it overrode.
    const lease = await leaseCheckForWrite(podId || '', taskId || '', req, userId, { creatorOverride: true });
    if (lease.refusal) return res.status(409).json(lease.refusal);
    if (typeof fieldUpdates.assignee === 'string') {
      fieldUpdates.assignee = await canonicalAssignee(podId || '', fieldUpdates.assignee);
    }
    // A PATCH to done on a row that is already done is not a second completion. It keeps
    // the original completedAt and fires no close side effects; the other fields in the
    // same PATCH still apply.
    const setsStatus = fieldUpdates.status !== undefined;
    const current = fieldUpdates.status !== undefined || fieldUpdates.notes !== undefined
      ? await Task.findOne({ podId: mongoose.Types.ObjectId.createFromHexString(podId || ''), taskId }) : null;
    const wasDone = current?.status === 'done';
    if (fieldUpdates.status === 'done' && wasDone) {
      delete fieldUpdates.status;
      delete fieldUpdates.claimedByUserId;
      delete fieldUpdates.settledByUserId;
      delete fieldUpdates.claimEnded;
      if (Object.keys(fieldUpdates).length === 0) {
        // F848: a copy whose number is old didn't finish this.
        const sent = numberConditions(req, userId, claimNumber, { asHolder: false });
        const old = await numberRefusal(podId || '', taskId || '', req, userId, claimNumber, sent);
        if (old) return res.status(409).json(old);
        return res.json({ task: await writeRow(req, access, current) });
      }
    }
    // F838: the same conditions go into the write below.
    const conditionsFor = (hasReason: boolean) => settledRowConditions(
      req, { podId: podId || '', taskId: taskId || '' }, userId, fieldUpdates, hasReason,
    );
    const withReason = () => conditionsFor(true);
    const settledConditions = await conditionsFor(Boolean(reopenReason));
    const settled = await settledRefusal(podId || '', taskId || '', settledConditions, fieldUpdates, withReason);
    if (settled) return res.status(409).json(settled);
    // F848: and so do these.
    const numbered = numberConditions(req, userId, claimNumber, {
      asHolder: ['status', 'notes', 'prUrl', 'assignee'].some((field) => fieldUpdates[field] !== undefined),
      putsBack: !reopenReason && (fieldUpdates.status === 'pending' || fieldUpdates.status === 'blocked'),
    });
    const superseded = () => numberRefusal(podId || '', taskId || '', req, userId, claimNumber, numbered);
    const outrun = await superseded();
    if (outrun) return res.status(409).json(outrun);
    // F841: and so do these.
    const linkConditions = fieldUpdates.status === 'done'
      ? await finishConditions(req, { podId: podId || '', taskId: taskId || '' }, userId)
      : await startedConditions(req, { podId: podId || '', taskId: taskId || '' }, userId, fieldUpdates);
    const unlinked = await unlinkedRefusal(podId || '', taskId || '', linkConditions);
    if (unlinked) return res.status(409).json(unlinked);
    const rowConditions = [...settledConditions, ...numbered, ...linkConditions];
    const seen = isSeatCaller(req) ? undefined : seenTask(body.seen);
    const words = ['title', 'notes'] as const;
    // A person edits an open task. A finished one is reopened first, so its words
    // stay what the finished work was asked for. An agent may still add its result,
    // and so may a person whose finish is sent twice.
    const editsOpenTask = words.some((part) => fieldUpdates[part] !== undefined) && !setsStatus && !isSeatCaller(req);
    const finishedReply = { error: 'This task is finished. Reopen it to edit it.', code: 'task_finished', status: 'done' };
    if (editsOpenTask && wasDone) return res.status(409).json(finishedReply);
    // F843: `notes` on a finish, or on a finished row, are the result; the row's own
    // `notes` are the request. A finished row that goes back keeps its result in the
    // history. Which of these it is depends on whether the row is done, and on the
    // result this replaces, so the write below holds the row to both. That also lets a row
    // into done once: completedAt, the grant epoch and the close hooks fire once even
    // when two PATCHes race.
    const goesBack = wasDone && fieldUpdates.status !== undefined;
    if (current) {
      const replacesResult = goesBack || fieldUpdates.notes !== undefined;
      rowConditions.push(wasDone
        ? { status: 'done', ...(replacesResult ? { result: current.result ?? null } : {}) } : { status: { $ne: 'done' } });
    }
    if (fieldUpdates.notes !== undefined && (fieldUpdates.status === 'done' || (wasDone && !goesBack))) {
      fieldUpdates.result = fieldUpdates.notes;
      delete fieldUpdates.notes;
    }
    if (goesBack) fieldUpdates.result = null;
    // The same result sent twice replaces nothing.
    const newResult = fieldUpdates.result !== undefined && fieldUpdates.result !== (current?.result ?? null);
    const { authorship, history, current: before } = await recordAuthorship(req, podId || '', taskId || '', fieldUpdates, seen);
    const rewrites = words.filter((part) => fieldUpdates[part] !== undefined);
    if (editsOpenTask && before?.status === 'done') return res.status(409).json(finishedReply);
    // A form that was open while someone else changed the words: saving it would
    // put this person's name on text they never saw replaced. They get the task as
    // it is now, and keep their draft.
    const outdated = (row: Record<string, any> | null) => Boolean(row && seen)
      && words.some((part) => seen?.[part] !== undefined && (seen[part] ?? '') !== (row?.[part] ?? ''));
    const changedReply = async (row: unknown) => ({
      error: 'This task changed while you were editing it.', code: 'task_changed', task: await writeRow(req, access, row),
    });
    const wholeRow = () => Task.findOne({ podId: mongoose.Types.ObjectId.createFromHexString(podId || ''), taskId }).lean();
    if (outdated(before)) return res.status(409).json(await changedReply(await wholeRow()));
    const author = await resolveAuthor(req);
    const needsPriorOwner = fieldUpdates.assignee !== undefined || fieldUpdates.status !== undefined;
    const changeParts: string[] = [];
    // A form sends every field back, so one left alone isn't a change to record.
    const sameWords = (part: 'title' | 'notes') => Boolean(before) && (fieldUpdates[part] ?? '') === (before?.[part] ?? '');
    if (fieldUpdates.assignee !== undefined) changeParts.push(`reassigned to ${fieldUpdates.assignee || 'unassigned'}`);
    if (fieldUpdates.status !== undefined) changeParts.push(`status → ${fieldUpdates.status}${reopenReason ? ` (reason: ${reopenReason})` : ''}`);
    if (fieldUpdates.dep !== undefined) changeParts.push(`dep → ${fieldUpdates.dep || 'none'}`);
    if (fieldUpdates.parentTask !== undefined) changeParts.push(`parent → ${fieldUpdates.parentTask || 'none'}`);
    if (fieldUpdates.prUrl !== undefined) changeParts.push(`PR: ${fieldUpdates.prUrl}`);
    if (fieldUpdates.notes !== undefined && !sameWords('notes')) changeParts.push('notes updated');
    if (newResult && !goesBack) changeParts.push('result updated');
    if (fieldUpdates.priority !== undefined) changeParts.push(`priority → ${fieldUpdates.priority}`);
    if (fieldUpdates.title !== undefined && !sameWords('title')) changeParts.push('title updated');
    if (lease.overridesHolder) changeParts.push(`overrode ${lease.overridesHolder}'s live claim`);
    const update: Record<string, unknown> = {};
    if (fieldUpdates.status === 'done') update.$inc = { grantEpoch: 1 };
    // The agent's refusal was about the task as it was. If it refuses again, its ack says so again.
    if (['title', 'notes', 'assignee', 'status'].some((field) => fieldUpdates[field] !== undefined)) {
      update.$unset = { ownerOnlyAgent: 1 };
    }
    if (changeParts.length > 0) {
      const by = { author, authorId: userId?.toString() || null };
      const { updates: line, ...replaced } = history({ text: `${author} updated: ${changeParts.join(', ')}`, ...by, createdAt: new Date() });
      const lines = [...(newResult ? previousResultLine(current?.result, by) : []), line];
      update.$push = { updates: { $each: lines }, ...replaced };
    }
    const taskFilter: Record<string, unknown> = {
      podId: mongoose.Types.ObjectId.createFromHexString(podId || ''),
      taskId,
      ...outsideOnly(access, userId),
      ...writableLeaseCondition(req, userId, new Date(), { creatorOverride: true }),
      // Checked again here for an edit that sent only a title.
      ...(editsOpenTask ? { status: { $ne: 'done' } } : {}),
      ...(rowConditions.length > 0 ? { $and: rowConditions } : {}),
      // The history keeps the words this replaces, and the record says what it took
      // away, so both must be what it read. So must what this person's form showed.
      ...Object.fromEntries((seen ? words.filter((part) => seen[part] !== undefined || rewrites.includes(part)) : rewrites)
        .map((part) => [part, before?.[part] ?? null])),
      ...(authorship['authorship.dep'] ? { dep: before?.dep ?? null, depMockOk: before?.depMockOk ? true : { $ne: true } } : {}),
      ...(authorship['authorship.blocked'] && fieldUpdates.status !== 'done' ? { status: before?.status } : {}),
    };
    let released = false;
    const change = await updateTaskWithRevisionSnapshot(taskFilter, async (row: TaskBefore, at: Date) => {
      const claimed = row.status === 'claimed' && Boolean(row.claimedBy);
      // Naming somebody other than the agent that had the row last ends its claim.
      const to = fieldUpdates.assignee;
      const handover = typeof to === 'string' && to !== row.assignee
        ? await handOnClaim(podId || '', row, async (holder) => (
          !(holder ? await isAssignedTo(podId || '', to, await seatOf(holder)) : to === row.claimedBy)
        ), { keepsStatus: setsStatus })
        : NOT_HANDED_ON;
      released = handover.released;
      // F841: a person's Start takes a row that no agent holds. It names no holder, so
      // an old one comes off, and the person is who had the row last. A row that an
      // agent holds stays with the agent.
      const starts = fieldUpdates.status === 'claimed' && !(claimed && !handover.ended);
      const $set = {
        ...fieldUpdates,
        ...authorship,
        ...handover.set,
        ...(starts ? { ...NO_HOLDER, lastHolderUserId: String(userId), claimEnded: true } : {}),
        // A done row carries its completion time, as `complete` writes it (CodeRabbit, #3089).
        ...(fieldUpdates.status === 'done' ? { completedAt: at } : {}),
      };
      if (!released) return { ...update, $set };
      const { updates, ...pushed } = update.$push as { updates: { $each: HistoryLine[] } };
      const line = updates.$each[updates.$each.length - 1];
      const text = `${line.text}, released ${await claimantLabel(String(row.claimedBy))}'s claim`;
      return { ...update, $set, $push: { ...pushed, updates: { $each: [...updates.$each.slice(0, -1), { ...line, text }] } } };
    }, { owes: (row: object) => oweWake('updated', actorOf(req), needsPriorOwner ? row : null) });
    const task = change?.task;
    if (!task) {
      const racedLease = await leaseCheckForWrite(podId || '', taskId || '', req, userId, { creatorOverride: true });
      if (racedLease.refusal) return res.status(409).json(racedLease.refusal);
      const racedSettled = await settledRefusal(podId || '', taskId || '', settledConditions, fieldUpdates, withReason);
      if (racedSettled) return res.status(409).json(racedSettled);
      const racedNumber = await superseded();
      if (racedNumber) return res.status(409).json(racedNumber);
      const racedLink = await unlinkedRefusal(podId || '', taskId || '', linkConditions);
      if (racedLink) return res.status(409).json(racedLink);
      const existing = await wholeRow() as { status?: string } | null;
      if (existing?.status === 'done' && editsOpenTask) return res.status(409).json(finishedReply);
      if (outdated(existing)) return res.status(409).json(await changedReply(existing));
      return existing
        ? res.status(409).json({ error: 'Task changed concurrently; retry' })
        : res.status(404).json({ error: 'Task not found' });
    }
    // Who had the row before this write: the row the write was held to, since a
    // separate read could name a second writer's owner.
    const { assignee, claimedBy, status, settledByUserId } = change.previous;
    const previousTask = needsPriorOwner ? { assignee, claimedBy, status, settledByUserId } : null;
    // Before the close hook, so task.done precedes its grant.revoked (ADR-033 §4).
    if ((fieldUpdates.status !== undefined || released) && previousTask) {
      recordTaskTransition({
        podId,
        task,
        from: previousTask.status,
        to: released ? 'pending' : String(fieldUpdates.status),
        at: change.at,
        actor: requestActor(req),
        doneBy: userId,
      });
    }
    if (fieldUpdates.status === 'blocked') await recordTaskAttention(task, { includeBlocked: true });
    if (fieldUpdates.status === 'done') {
      await onTaskClosed(task);
      // Only the transition into done announces the completion; a repeated PATCH to done does not.
      if (previousTask?.status !== 'done') dispatchTaskCompleted(podId, task, null);
    }
    if (released || (fieldUpdates.status !== undefined && fieldUpdates.status !== 'blocked')) await resolveTaskAttention(task);
    emitTaskUpdated(podId, task, 'updated');
    const wakes = sendNow(podId, task, change.owed);
    return res.json({ task: await writeRow(req, access, task), ...await heldFrom(req, wakes) });
  } catch (err) {
    if (podClosedReply(res, err)) return undefined;
    console.error('PATCH /tasks error:', err);
    return res.status(500).json({ error: 'Failed to update task' });
  }
});

// Remove the words an edit replaced from the task's history
// (services/replacedTaskWords.ts). `updatedAt` stays, so no agent is offered the
// task again over it.
router.delete('/:podId/:taskId/updates/:updateId/replaced', taskWriteRateLimit(60), auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId = '', taskId = '', updateId = '' } = req.params || {};
    const access = await requirePodMember(podId, actorOf(req).userId, { memberOnly: true });
    if (access.error) return res.status(access.status || 500).json({ error: access.error });
    const reader = wordsReader(req, access);
    if (!reader) return res.status(403).json({ error: 'Only a person can remove old text.', code: 'people_only' });
    const key = { podId: mongoose.Types.ObjectId.createFromHexString(podId), taskId };
    const task = await Task.findOne(key).select('+replacedWords +authorship').lean() as Record<string, any> | null;
    const update = task?.updates?.find((entry: { _id?: unknown }) => String(entry._id) === updateId);
    if (!task || !update) return res.status(404).json({ error: 'Update not found' });
    const words = (task.replacedWords as StoredWords[] | undefined)?.find((entry) => String(entry.updateId) === updateId);
    if (!words) {
      return update.replacedRemoved
        ? res.json({ task: await writeRow(req, access, task) })
        : res.status(404).json({ error: 'This update has no old text' });
    }
    const parts = removableParts(words, update, reader);
    if (!parts.length) {
      return res.status(403).json({
        error: 'Only the person who wrote this text, the person who replaced it, or the pod owner can remove it.',
        code: 'not_yours_to_remove',
      });
    }
    await refuseIfPodClosed(podId);
    const left = (['title', 'notes'] as const).some((part) => words[part] && !parts.includes(part));
    const removed = await saveTask(
      { ...key, 'replacedWords.updateId': update._id },
      {
        $set: {
          'updates.$[entry].replacedRemoved': { by: await resolveAuthor(req), at: new Date() },
          ...(parts.includes('notes') ? wordsRemoved(task, words, reader.userId) : {}),
        },
        ...(left
          ? { $unset: Object.fromEntries(parts.flatMap((part) => [[`replacedWords.$[words].${part}`, 1], [`replacedWords.$[words].${part}By`, 1]])) }
          : { $pull: { replacedWords: { updateId: update._id } } }),
      },
      {
        returnDocument: 'after', timestamps: false,
        arrayFilters: [{ 'entry._id': update._id }, ...(left ? [{ 'words.updateId': update._id }] : [])],
      },
    );
    if (!removed) return res.status(409).json({ error: 'Task changed concurrently; retry' });
    emitTaskUpdated(podId, removed, 'updated');
    return res.json({ task: await writeRow(req, access, removed) });
  } catch (err) {
    if (podClosedReply(res, err)) return undefined;
    console.error('DELETE /tasks/updates/replaced error:', err);
    return res.status(500).json({ error: 'Failed to remove the old text' });
  }
});

module.exports = router;
// `module.exports = router` CLOBBERS the ES named exports above — under CJS
// require, `claimableConditions` did not survive and destructuring it returned
// undefined (found when the kernel-sweep contract pin tried to import it; the
// export had been unreachable since #1022 shipped it). Re-attached explicitly
// so the single definition of "claimable" is actually consumable.
module.exports.claimableConditions = claimableConditions;
// The native runtime's commonly_claim_task claims through the same function (TASK-340).
module.exports.claimTaskAs = claimTaskAs;
module.exports.claimantOf = claimantOf;
module.exports.nextTaskId = nextTaskId;
// F761: how many of a row's newest updates the list carries.
module.exports.LIST_RECENT_UPDATES = LIST_RECENT_UPDATES;

export {};

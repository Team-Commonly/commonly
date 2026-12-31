/**
 * Whether a person did something in a pod after a given time, read from what
 * they left there. Nothing is recorded for this, so it also finds what a person
 * did just before the server stopped.
 */
import { Types } from 'mongoose';
import AgentEvent from '../models/AgentEvent';
import ApprovalAction from '../models/ApprovalAction';
import Post from '../models/Post';
import Task from '../models/Task';
import User from '../models/User';
import { carriesAgentMarkers, isReservedAgentEmail } from './agentIdentityService';
import { identityNames } from './agentNames';
import { seatKey, seatOfKey } from './agentWakeLimitStore';
import type { Seat } from './agentWakeLimitStore';
import { JOINABLE_ROW_AGE_MS } from './mentionCoalesce';

type Entry = { createdAt?: Date };
const after = <T extends Entry>(entries: T[] | undefined, since: Date): T[] => (entries || [])
  .filter(({ createdAt }) => createdAt && new Date(createdAt) > since);

type TaskHistory = { updates?: Array<Entry & { authorId?: string | null }> };
/** Who changed this task after `since`. */
export const taskAuthorsSince = (task: TaskHistory, since: Date): unknown[] => (
  after(task.updates, since).map(({ authorId }) => authorId)
);

// Agent rows written before `isBot` existed carry only the install markers
// (the derived address, botType, agentName), so a person is a row with neither
// the flag nor any of those markers. The address is checked as a domain here,
// not through isAgentOwnedRow: that guards adoption, where only this seat's own
// address counts. Erring toward "agent" only keeps a self-set row quiet.
export const anyPerson = async (ids: unknown[]): Promise<boolean> => {
  const unique = [...new Set(ids.map((id) => String(id || '')))].filter((id) => Types.ObjectId.isValid(id));
  if (!unique.length) return false;
  const users = await User.find({ _id: { $in: unique }, isBot: { $ne: true } })
    .select('email botType botMetadata.agentName').lean() as Array<{
      email?: string | null; botType?: string | null; botMetadata?: { agentName?: string | null } | null;
    }>;
  return users.some((user) => !isReservedAgentEmail(user.email) && !carriesAgentMarkers(user));
};

/** A person posted in the pod, or created or changed a task in it. */
export const personPostedOrChangedTaskSince = async (podId: Types.ObjectId, since: Date): Promise<boolean> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AgentMessageService = require('./agentMessageService');
  const tasks = await Task.find({ podId, 'updates.createdAt': { $gt: since } })
    .select('updates.authorId updates.createdAt').lean() as TaskHistory[];
  if (await anyPerson(tasks.flatMap((task) => taskAuthorsSince(task, since)))) return true;
  try {
    return await anyPerson(await AgentMessageService.authorIdsSince(podId, since));
  } catch (error) {
    // Fails closed: a person who can't be seen must not let agents go on. The
    // caller asks again on its next run.
    console.warn('[person-activity] pod activity unreadable:', String(podId), (error as Error).message);
    return false;
  }
};

/** A person acted in the pod: that, or they answered a request or commented on a post there (ADR-018 D6.6). */
export const personActedSince = async (podId: string, since: Date): Promise<boolean> => {
  const pod = new Types.ObjectId(podId);
  if (await personPostedOrChangedTaskSince(pod, since)) return true;
  // Only a person can answer a request, and one that ran out has no resolvedBy.
  if (await ApprovalAction.exists({ podId: pod, resolvedAt: { $gt: since }, resolvedBy: { $ne: null } })) return true;
  const posts = await Post.find({ podId: pod, 'comments.createdAt': { $gt: since } })
    .select('comments.userId comments.createdAt').lean() as unknown as Array<{ comments?: Array<Entry & { userId?: unknown }> }>;
  return anyPerson(posts.flatMap(({ comments }) => after(comments, since).map(({ userId }) => userId)));
};

/**
 * Whether this person installed the agent. Everyone who did counts: an agent
 * several people share has no sole owner, and its private chats would otherwise
 * wait for good.
 */
export const hasInstalled = async (userId: unknown, { agentName, instanceId }: Seat): Promise<boolean> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { ownsRuntimeIdentity } = require('./runtimeIdentityOwnership') as typeof import('./runtimeIdentityOwnership');
  const ownership = await ownsRuntimeIdentity(userId, agentName.toLowerCase(), String(instanceId || 'default'));
  return ownership.owned || ownership.failure !== 'owner_installation_missing';
};

type Wake = {
  type: string; createdAt: Date;
  payload?: {
    userId?: unknown; addressed?: boolean; unnamed?: string; triggerAuthor?: unknown; welcomeWake?: unknown; handoffFrom?: unknown;
    coalesced?: Array<{ kind?: string; userId?: unknown; createdAt?: string | Date }>;
  };
};
/** Not a message its author wrote to this agent: the server's own, one it only listens to, or one passed on to it. */
const notToThisAgent = ({ type, payload }: Wake): boolean => Boolean(
  payload?.triggerAuthor || payload?.welcomeWake || payload?.handoffFrom
  || payload?.unnamed === 'listener' || payload?.unnamed === 'handoff'
  || (type === 'message.posted' && !payload?.addressed && !payload?.unnamed),
);
/** Everyone who wrote to this agent itself after `since`, in any pod, read from the wakes their messages left. */
const authorsWritingTo = async (seat: Seat, since: Date): Promise<string[]> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { AgentInstallation } = require('../models/AgentRegistry');
  const agentName = { $in: identityNames(seat.agentName) };
  // An instance id is matched without case, and the index has it as it was stored.
  const spellings = (await AgentInstallation.distinct('instanceId', { agentName }) as string[])
    .filter((instanceId) => seatKey({ ...seat, instanceId }) === seatKey(seat));
  const wakes = await AgentEvent.find({
    agentName,
    instanceId: { $in: spellings },
    createdAt: { $gt: new Date(since.getTime() - JOINABLE_ROW_AGE_MS) }, // A message can join a wake that old.
    type: { $in: ['chat.mention', 'thread.mention', 'message.posted'] },
    deliveryMode: 'wake',
    wokenBy: null, // An agent's.
  }).select([
    'type createdAt payload.userId payload.addressed payload.unnamed payload.triggerAuthor payload.welcomeWake',
    'payload.handoffFrom payload.coalesced.kind payload.coalesced.userId payload.coalesced.createdAt',
  ].join(' ')).lean() as unknown as Wake[];
  const authors = wakes.flatMap((wake) => [
    ...(notToThisAgent(wake) ? [] : after([wake], since).map(({ payload }) => payload?.userId)),
    ...(wake.payload?.coalesced || [])
      .filter(({ kind, createdAt }) => !kind && createdAt && new Date(createdAt) > since).map(({ userId }) => userId),
  ]);
  return [...new Set(authors.filter(Boolean).map(String))];
};

/**
 * No person can write in a private chat between two agents. There it counts
 * when someone who installed one of the two (`agents`, as `name:instance`)
 * writes to that agent, in any pod.
 */
export const installerWroteSince = async (agents: string[], since: Date): Promise<boolean> => {
  for (const seat of agents.map(seatOfKey)) {
    // eslint-disable-next-line no-await-in-loop -- two agents, and seldom more than one person
    for (const userId of await authorsWritingTo(seat, since)) {
      // eslint-disable-next-line no-await-in-loop
      if (await hasInstalled(userId, seat) && await anyPerson([userId])) return true;
    }
  }
  return false;
};

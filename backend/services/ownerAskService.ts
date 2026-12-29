/**
 * "Ask it yourself": what an owner gets when their agent, on their own login,
 * refuses someone else's request (docs/agents/byo-account-use.md).
 *
 * The refusal stands. The server keeps a pointer to the request, tells the
 * owner once, and hands them a draft that quotes it. It sends nothing and wakes
 * nobody: only a message the owner writes and sends reaches the agent, by the
 * ordinary mention path, and the agent's CLI judges that message like any other.
 *
 * The request's words go only to an owner who is a listed member of the pod it
 * was made in. `isListedPodMember` decides that, never `canViewPod`, which lets
 * a site admin into any pod.
 */
import AgentCredential from '../models/AgentCredential';
import Pod from '../models/Pod';
import Post from '../models/Post';
import Task from '../models/Task';
import User from '../models/User';
import * as ownerAsks from '../repositories/ownerAskRepository';
import { escapeRegExp } from '../utils/escape';
import { describeError } from '../utils/safeErrorLog';
import { emitOwnerAskedLine } from './systemActionLineService';
import { resolveAssigneeAgent } from './taskAssigneeService';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const ApprovalAction = require('../models/ApprovalAction');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isListedPodMember } = require('../utils/isPodMember');

type Row = Record<string, any>;
type Ask = ownerAsks.OwnerAskRecord;
type Answer = { status: number; body: Record<string, unknown> };

const DIRECT_POD_TYPES = ['agent-room', 'agent-dm', 'agent-admin'];
const OBJECT_ID = /^[a-f0-9]{24}$/i;
const PERSON_FIELDS = 'username displayName profilePicture isBot botMetadata';
const NOT_FOUND: Answer = { status: 404, body: { error: 'not_found', message: 'Not found' } };
const REQUEST_GONE: Answer = { status: 410, body: { code: 'request_gone', message: 'The request was deleted' } };
const NOT_WAITING: Answer = { status: 409, body: { code: 'not_waiting', message: "The agent hasn't refused this task as it is now" } };

const isId = (value: unknown): value is string => typeof value === 'string' && OBJECT_ID.test(value);
const nameOf = (user: Row | null | undefined): string => {
  if (!user) return '';
  const name = user.isBot
    ? AgentIdentityService.resolveAgentDisplayLabel(user, user.botMetadata?.agentName || user.username || 'Agent')
    : user.displayName || user.username;
  // It goes into lines and into the owner's own message, so it is one line of
  // visible characters: nothing in it can break out of a quote or hide a handle.
  return String(name || '').replace(/\p{Cc}/gu, ' ').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim();
};
const targetOf = (agent: Row): { agentName: string; instanceId: string } => ({
  agentName: String(agent.botMetadata?.agentName || agent.username || '').toLowerCase(),
  instanceId: String(agent.botMetadata?.instanceId || 'default'),
});
const keyOf = (user: Row): string => {
  const { agentName, instanceId } = targetOf(user);
  return `${agentName}:${instanceId}`;
};

/** The person an agent's CLI takes requests from, by the same rule as the `accountUse` stamp. */
const loginOwnerOf = async (agent: Row): Promise<string | null> => {
  if (agent.botMetadata?.ownerUserId) return String(agent.botMetadata.ownerUserId);
  const owners = await AgentCredential.distinct('ownerUserId', {
    agentUserId: agent._id, kind: 'runtime', status: 'active',
  });
  return owners.length === 1 && owners[0] ? String(owners[0]) : null;
};

const mayAskIn = (pod: Row | null, ownerUserId: unknown): boolean => Boolean(pod)
  && !DIRECT_POD_TYPES.includes(String(pod?.type))
  && pod?.publicRead !== true && pod?.communityListed !== true
  && isListedPodMember(pod, ownerUserId);

const readPod = (podId: unknown): Promise<Row | null> => (
  Pod.findById(podId as never).select('name type members publicRead communityListed').lean() as unknown as Promise<Row | null>
);

const readMessage = async (id: string): Promise<{
  podId: string; userId: string; content: string; threadRootId: string | null;
} | null> => {
  if (!process.env.PG_HOST) return null;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const row = await require('../models/pg/Message').findById(id);
  return row && {
    podId: String(row.pod_id),
    userId: String(row.user_id),
    content: String(row.content || ''),
    threadRootId: row.thread_root_id ? String(row.thread_root_id) : null,
  };
};

const numericId = (value: unknown): string | null => (/^\d+$/.test(String(value ?? '')) ? String(value) : null);

/**
 * A held request's words, from the message or comment it was made in. Its row
 * names that and is never read for the words: they leave the row once the
 * request is decided. Null when the message or comment is gone.
 */
const readHeldRequest = async (
  approvalId: unknown, podId: string, askerUserId: string,
): Promise<{ text: string; messageId: string | null } | null> => {
  const held = await ApprovalAction.findById(approvalId).select('heldEvent').lean() as Row | null;
  const { messageId, thread } = held?.heldEvent?.payload || {};
  const id = numericId(messageId);
  if (id) {
    const message = await readMessage(id);
    return message?.podId === podId && message.userId === askerUserId ? { text: message.content, messageId: id } : null;
  }
  const { postId, commentId } = (thread || {}) as { postId?: unknown; commentId?: unknown };
  if (!isId(String(postId)) || !isId(String(commentId))) return null;
  const post = await Post.findOne({ _id: postId, podId, 'comments._id': commentId } as never)
    .select('comments.$').lean() as unknown as Row | null;
  const comment = post?.comments?.[0];
  return comment && String(comment.userId) === askerUserId ? { text: String(comment.text), messageId: null } : null;
};

/** `notice`: the owner is told about this one, so it counts against the hour. */
const createAsk = ({ agent, ownerUserId, asker, podId, source, threadRootId = null }: {
  agent: Row; ownerUserId: unknown; asker: Row; podId: unknown; source: ownerAsks.OwnerAskSource; threadRootId?: string | null;
}, { notice }: { notice: boolean }): Promise<Ask | null> => ownerAsks.create({
  podId: String(podId),
  agentUserId: String(agent._id),
  agentKey: keyOf(agent),
  ownerUserId: String(ownerUserId),
  askerUserId: String(asker._id),
  askerIsAgent: asker.isBot === true,
  source,
  threadRootId,
}, { notice });

const warn = (what: string, error: unknown): void => {
  console.warn(`[owner-ask] ${what}:`, describeError(error).message);
};

const postLine = async (
  { ask, agent, asker, owner, task, replyTo }: {
    ask: Ask; agent: Row; asker: Row; owner: Row; task?: string; replyTo?: string;
  },
): Promise<void> => {
  try {
    await ownerAsks.setLine(ask.id, await emitOwnerAskedLine({
      podId: String(ask.podId),
      actorUserId: String(agent._id),
      actorUsername: agent.username,
      actorAvatarUrl: agent.profilePicture || null,
      actorIsBot: true,
      askId: ask.id,
      agentLabel: nameOf(agent),
      agentKey: ask.agentKey,
      askerName: nameOf(asker),
      askerKey: asker.isBot ? keyOf(asker) : String(asker._id),
      ownerName: nameOf(owner),
      task,
      messageId: replyTo ?? null,
      threadRootId: ask.threadRootId,
    }));
  } catch (error) {
    warn('line not posted', error);
  }
};

const notify = async (ask: Ask, { agent, asker, pod }: {
  agent: Row; asker: Row; pod: Row;
}): Promise<void> => {
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    await require('./attentionItemService').recordOwnerAsk({
      askId: ask.id,
      recipientUserId: ask.ownerUserId,
      podId: ask.podId,
      podName: pod.name,
      askerUserId: asker._id,
      askerName: nameOf(asker),
      agentName: nameOf(agent),
    });
  } catch (error) {
    warn('owner not notified', error);
  }
};

/**
 * A message the agent refused. Makes the ask and tells the owner; returns it,
 * or null when there is none to make. Another agent's request is told on the
 * refusal line requestNotTakenService posts, so only a person's gets its own.
 */
export async function askOwnerAboutMessage({ podId, agent, owner, asker, messageId, runRequestId }: {
  podId: unknown; agent: Row; owner: Row; asker: Row; messageId: unknown; runRequestId?: unknown;
}): Promise<Ask | null> {
  if (!messageId || String(asker._id) === String(owner._id)) return null;
  const pod = await readPod(podId);
  if (!pod || !mayAskIn(pod, owner._id)) return null;
  // The owner approved a card that already carries the ask.
  if (runRequestId && await ownerAsks.findBySource(
    String(agent._id), String(pod._id), { type: 'run_request', id: String(runRequestId) },
  )) return null;
  const message = await readMessage(String(messageId));
  // The event names the message; the store says whose it is and where.
  if (!message || message.podId !== String(pod._id) || message.userId !== String(asker._id)) return null;
  const ask = await createAsk({
    agent, ownerUserId: owner._id, asker, podId: pod._id,
    source: { type: 'message', id: String(messageId) }, threadRootId: message.threadRootId,
  }, { notice: true });
  if (!ask) return null;
  if (!asker.isBot) await postLine({ ask, agent, asker, owner, replyTo: String(messageId) });
  await notify(ask, { agent, asker, pod });
  return ask;
}

/**
 * Whether `agentUserId` refused this task as it is now. The board's line, its
 * draft, the button in the pod and the Activity item all go by this. A change to
 * the task's words, assignee or status clears it (routes/tasksApi.ts).
 */
const refusedBy = (task: Row, agentUserId: unknown): boolean => (
  task.status === 'pending' && String(task.ownerOnlyAgent?.agentUserId || '') === String(agentUserId)
);

/** Whether the board can offer the task's draft to `userId`, whose agent refused it (`draftForTask`). */
export const canAskForTask = (task: Row, pod: Row | null | undefined, userId: unknown): boolean => {
  const by = String(task.createdByUserId || '');
  const agentUserId = String(task.ownerOnlyAgent?.agentUserId || '');
  return refusedBy(task, agentUserId) && task.ownerOnlyAgent.ownerUserId === String(userId)
    && isId(by) && by !== String(userId) && by !== agentUserId && mayAskIn(pod || null, userId);
};

const taskRequest = (task: Row): string => (
  [`${task.taskId}: ${task.title}`, String(task.notes || '').trim()].filter(Boolean).join('\n')
);

/**
 * Tasks the agent just refused to start: one ask for each person or agent that
 * wrote some of them. `tasks` are newly refused. `again` were refused before and
 * the wake refused at `wokenAt` named them: the owner may have asked for one
 * before that wake, and the agent has refused it since. An ask the owner sent is
 * then open again. They are told once an hour, whichever of these it is about.
 */
export async function askOwnerAboutTasks({ podId, agent, ownerUserId, tasks, again = [], wokenAt }: {
  podId: unknown; agent: Row; ownerUserId: string; tasks: Row[]; again?: Row[]; wokenAt?: Date;
}): Promise<void> {
  const pod = await readPod(podId);
  if (!pod || !mayAskIn(pod, ownerUserId)) return;
  const which = { podId: String(pod._id), agentUserId: String(agent._id), ownerUserId };
  const reopened = [
    ...await ownerAsks.reopenTasks({ ...which, taskIds: tasks.map((task) => task.taskId) }),
    ...wokenAt ? await ownerAsks.reopenTasks({ ...which, taskIds: again.map((task) => task.taskId), sentBefore: wokenAt }) : [],
  ];
  const firstBy = new Map<string, Row>();
  tasks.forEach((task) => {
    const by = String(task.createdByUserId || '');
    // An agent that wrote a task for itself has asked nobody.
    if (isId(by) && by !== ownerUserId && by !== String(agent._id) && !firstBy.has(by)
      && !reopened.some((ask) => ask.source.id === task.taskId)) firstBy.set(by, task);
  });
  const askers = [...new Set([...firstBy.keys(), ...reopened.map((ask) => ask.askerUserId)])];
  if (!askers.length) return;
  const people = await User.find({ _id: { $in: [ownerUserId, ...askers] } })
    .select(PERSON_FIELDS).lean() as unknown as Row[];
  const owner = people.find((user) => String(user._id) === ownerUserId);
  if (!owner || owner.isBot) return;
  for (const asker of people.filter((user) => user !== owner)) {
    const task = firstBy.get(String(asker._id));
    // eslint-disable-next-line no-await-in-loop -- one per author of the tasks just refused
    let ask = task ? await createAsk({
      agent, ownerUserId, asker, podId: pod._id, source: { type: 'task', id: task.taskId },
    }, { notice: true }) : null;
    const back = reopened.find((row) => row.askerUserId === String(asker._id));
    // eslint-disable-next-line no-await-in-loop
    if (!ask && back && await ownerAsks.claimNotice(back)) ask = back;
    if (ask) {
      // eslint-disable-next-line no-await-in-loop
      await postLine({ ask, agent, asker, owner, task: ask.source.id });
      // eslint-disable-next-line no-await-in-loop
      await notify(ask, { agent, asker, pod });
    }
  }
}

/**
 * The ask behind a held request's card, when approving it can't run it. The
 * card is the owner's notice, so this posts no line and sends nothing. Null
 * when the approver isn't the login's owner or can't be shown the request
 * here: the card then keeps its ordinary Approve.
 */
export async function askForRunRequest({ approvalId, podId, agentName, instanceId, ownerUserId, requesterUserId, threadRootId }: {
  approvalId: unknown; podId: unknown; agentName: string; instanceId: string;
  ownerUserId: string; requesterUserId: string; threadRootId?: string | null;
}): Promise<{ id: string; ownerName: string } | null> {
  try {
    const [agent, asker, owner, pod] = await Promise.all([
      User.findOne({
        isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId,
      }).select(PERSON_FIELDS).lean() as unknown as Promise<Row | null>,
      User.findById(requesterUserId).select(PERSON_FIELDS).lean() as unknown as Promise<Row | null>,
      User.findById(ownerUserId).select(PERSON_FIELDS).lean() as unknown as Promise<Row | null>,
      readPod(podId),
    ]);
    if (!agent || !asker || !pod || !mayAskIn(pod, ownerUserId) || String(asker._id) === ownerUserId) return null;
    if (await loginOwnerOf(agent) !== ownerUserId) return null;
    if (!await readHeldRequest(approvalId, String(pod._id), String(asker._id))) return null;
    const ask = await createAsk({
      agent, ownerUserId, asker, podId: pod._id,
      source: { type: 'run_request', id: String(approvalId) }, threadRootId: threadRootId ? String(threadRootId) : null,
    }, { notice: false });
    return ask && { id: ask.id, ownerName: nameOf(owner) };
  } catch (error) {
    warn('held request keeps its ordinary card', error);
    return null;
  }
}

/**
 * Text with the `@` taken off every handle in `names`, wherever it sits, so
 * quoting it addresses nobody. The mention code matches a handle after any
 * character, so removing one `@` can complete another handle ("@or@nova"):
 * it goes round until nothing is left. An `@` that names nobody here stays.
 * A match starts only where a run of `@` does: tried from each `@` of a long
 * run in turn, it would hold up the server for minutes.
 */
export function quietHandles(text: string, names: Iterable<string>): string {
  const wanted = [...names].filter(Boolean).map(escapeRegExp);
  if (!wanted.length) return text;
  const handle = new RegExp(`(?<!@)@+(?=(?:${wanted.join('|')})(?![a-z0-9_-]))`, 'gi');
  let quiet = text;
  for (let before = ''; before !== quiet;) {
    before = quiet;
    quiet = quiet.replace(handle, '');
  }
  return quiet;
}

/** Everything an `@` can reach in this pod when `senderId` writes it, and the agents' own map. */
const handlesIn = async (pod: Row, senderId: string): Promise<{ map: Map<string, unknown>; names: Set<string> }> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const mentions = require('./agentMentionService');
  const [map, people, contacts] = await Promise.all([
    mentions.loadPodMentionMap(pod._id) as Promise<Map<string, unknown>>,
    User.find({ _id: { $in: pod.members || [] }, isBot: { $ne: true } }).select('username').lean() as unknown as Promise<Row[]>,
    mentions.contactAliases(pod._id, senderId) as Promise<string[]>,
  ]);
  const names = new Set<string>([
    ...map.keys(),
    ...(Object.values(mentions.MENTION_ALIASES) as string[][]).flat(),
    ...people.map((user) => String(user.username || '').trim()),
    ...contacts,
  ]);
  return { map, names };
};

/** The request as it is now, or null when it was deleted. `waiting`: false for a task the agent isn't refusing now. */
const readRequest = async (ask: Ask): Promise<{ text: string; messageId: string | null; waiting: boolean } | null> => {
  if (ask.source.type === 'task') {
    const task = await Task.findOne({ podId: ask.podId, taskId: ask.source.id } as never)
      .select('taskId title notes status ownerOnlyAgent').lean() as unknown as Row | null;
    return task && { text: taskRequest(task), messageId: null, waiting: refusedBy(task, ask.agentUserId) };
  }
  if (ask.source.type === 'run_request') {
    const held = await readHeldRequest(ask.source.id, String(ask.podId), String(ask.askerUserId));
    return held && { ...held, waiting: true };
  }
  const message = await readMessage(ask.source.id);
  if (!message || message.podId !== String(ask.podId) || message.userId !== String(ask.askerUserId)) return null;
  return { text: message.content, messageId: numericId(ask.source.id), waiting: true };
};

/**
 * What the owner's Activity shows for these open asks, read now because the
 * items keep none of the words. By ask id, and for a held request by approval
 * id: the text, `gone` when the request was deleted, or `not-waiting` for a task
 * the agent isn't refusing as it is now. An ask that can't be read is left out.
 */
export async function requestsForActivity(ownerUserId: string, { askIds, approvalIds }: {
  askIds: string[]; approvalIds: string[];
}): Promise<Map<string, { text: string } | 'gone' | 'not-waiting'>> {
  const found = new Map<string, { text: string } | 'gone' | 'not-waiting'>();
  if (!askIds.length && !approvalIds.length) return found;
  try {
    const asks = await ownerAsks.listByIds(ownerUserId, askIds, approvalIds);
    await Promise.all(asks.map(async (ask) => {
      try {
        const request = await readRequest(ask);
        const shown = request && (request.waiting ? { text: request.text } : 'not-waiting' as const);
        found.set(ask.source.type === 'run_request' ? ask.source.id : ask.id, shown || 'gone');
      } catch (error) {
        warn('request not read for Activity', error);
      }
    }));
  } catch (error) {
    warn('requests not read for Activity', error);
  }
  return found;
}

const draftBody = async (ask: Ask, pod: Row): Promise<Answer> => {
  const request = await readRequest(ask);
  if (!request) return REQUEST_GONE;
  if (ask.status === 'open' && !request.waiting) return NOT_WAITING;
  const users = await User.find({ _id: { $in: [ask.agentUserId, ask.askerUserId] } })
    .select(PERSON_FIELDS).lean() as unknown as Row[];
  const agent = users.find((user) => String(user._id) === String(ask.agentUserId));
  if (!agent) return NOT_FOUND;
  const asker = users.find((user) => String(user._id) === String(ask.askerUserId));
  const { map, names } = await handlesIn(pod, String(ask.ownerUserId));
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { routedMentionHandle } = require('./agentMentionService');
  return {
    status: 200,
    body: {
      id: ask.id,
      podId: ask.podId,
      status: ask.status,
      threadRootId: ask.threadRootId || null,
      // A reply to an agent's message wakes that agent, and the owner is asking only their own.
      replyToMessageId: ask.askerIsAgent ? null : request.messageId,
      agent: { handle: routedMentionHandle(map, targetOf(agent)) || agent.username, name: nameOf(agent) },
      // The quote's first line names them, so a display name can't carry a handle either.
      asker: { name: quietHandles(nameOf(asker) || 'Someone', names), isAgent: ask.askerIsAgent },
      source: ask.source,
      // Every line break a reader may know becomes the one the page quotes by, so
      // no part of the request can show as a line outside the quote.
      request: quietHandles(request.text.replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, '\n'), names),
    },
  };
};

/** The caller's own asks in a pod they are in, without open ones for a task the agent isn't refusing now. */
export async function listAsks(callerId: string, podId: unknown): Promise<Row[]> {
  if (!isId(podId) || !isListedPodMember(await readPod(podId), callerId)) return [];
  const asks = await ownerAsks.listOwned(podId, callerId);
  const taskIds = asks.filter((ask) => ask.status === 'open' && ask.source.type === 'task').map((ask) => ask.source.id);
  const tasks = taskIds.length ? await Task.find({ podId, taskId: { $in: taskIds } } as never)
    .select('taskId status ownerOnlyAgent').lean() as unknown as Row[] : [];
  const waits = (ask: Ask) => ask.status !== 'open' || ask.source.type !== 'task'
    || tasks.some((task) => task.taskId === ask.source.id && refusedBy(task, ask.agentUserId));
  return asks.filter(waits).map(({ id, status, source, lineMessageId }) => ({ id, status, source, lineMessageId }));
}

export async function draftFor(callerId: string, id: unknown): Promise<Answer> {
  if (!isId(id)) return NOT_FOUND;
  const ask = await ownerAsks.findOwned(id, callerId);
  const pod = ask && await readPod(ask.podId);
  // One answer for "not yours" and "not there", so an id tells nobody anything.
  if (!ask || !pod || !isListedPodMember(pod, callerId)) return NOT_FOUND;
  return draftBody(ask, pod);
}

/** The draft for a task, from the board: the owner is already looking at it, so nobody is told. */
export async function draftForTask(callerId: string, podId: unknown, taskId: unknown): Promise<Answer> {
  if (!isId(podId) || typeof taskId !== 'string') return NOT_FOUND;
  const pod = await readPod(podId);
  if (!pod || !mayAskIn(pod, callerId)) return NOT_FOUND;
  const task = await Task.findOne({ podId, taskId } as never).select('taskId assignee createdByUserId status ownerOnlyAgent').lean() as unknown as Row | null;
  const assigned = task && await resolveAssigneeAgent(podId, task.assignee);
  if (!task || !assigned) return NOT_FOUND;
  const agent = await User.findOne({ isBot: true, username: assigned.username }).select(PERSON_FIELDS).lean() as unknown as Row | null;
  if (!agent || await loginOwnerOf(agent) !== callerId) return NOT_FOUND;
  if (!refusedBy(task, agent._id)) return NOT_WAITING;
  const source = { type: 'task' as const, id: String(task.taskId) };
  const existing = async () => {
    const found = await ownerAsks.findBySource(String(agent._id), podId, source);
    // An agent handed over since keeps its former owner's asks theirs.
    return found?.ownerUserId === callerId ? found : null;
  };
  let ask = await existing();
  if (!ask) {
    const by = String(task.createdByUserId || '');
    const asker = isId(by) && by !== callerId && by !== String(agent._id)
      ? await User.findById(by).select(PERSON_FIELDS).lean() as unknown as Row | null : null;
    if (!asker) return NOT_FOUND;
    ask = await createAsk({ agent, ownerUserId: callerId, asker, podId: pod._id, source }, { notice: false }) || await existing();
  }
  return ask ? draftBody(ask, pod) : NOT_FOUND;
}

const markLineSent = async (ask: Ask): Promise<void> => {
  if (!ask.lineMessageId) return;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const PGMessage = require('../models/pg/Message');
  const line = await PGMessage.findById(ask.lineMessageId);
  if (!line?.payload) return;
  const payload = { ...line.payload, sent: true };
  await PGMessage.updatePayload(ask.lineMessageId, payload);
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  require('../config/socket').getIO()?.to(`pod_${ask.podId}`).emit('messageUpdated', {
    messageId: ask.lineMessageId, podId: ask.podId, payload,
  });
};

/**
 * The owner's message was stored with this ask on it. The ask is sent only when
 * that message is really theirs, in the same pod, and mentions the agent in
 * `ownWords`, the message without its quote: a handle in there is the asker's.
 * Never throws. The message is stored by then, and its answer waits only a moment for this.
 */
export async function noteAskSent({ askId, authorUserId, podId, message, ownWords }: {
  askId: unknown; authorUserId: unknown; podId: unknown; message: Row; ownWords: string;
}): Promise<void> {
  if (!isId(askId)) return;
  try {
    const ask = await ownerAsks.findOwned(askId, String(authorUserId));
    if (ask?.podId !== String(podId) || ask.status !== 'open') return;
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { extractMentions, loadPodMentionMap } = require('./agentMentionService');
    const map = await loadPodMentionMap(ask.podId) as Map<string, { agentName: string; instanceId?: string }>;
    const named = (extractMentions(ownWords) as string[]).some((handle) => {
      const target = map.get(handle);
      return target && `${target.agentName}:${target.instanceId || 'default'}`.toLowerCase() === ask.agentKey.toLowerCase();
    });
    if (!named) return;
    if (!await ownerAsks.markSent(ask.id, String(message._id || message.id))) return;
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { resolveActioned } = require('./attentionItemService');
    await Promise.all([
      markLineSent(ask).catch((error) => warn('line still reads as waiting', error)),
      resolveActioned('owner_ask', ask.id),
      ask.source.type === 'run_request'
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        ? require('./approvalActionService').endAskedRunRequest(ask.source.id)
          .catch((error: unknown) => warn('card still open', error))
        : undefined,
    ]);
  } catch (error) {
    warn('not marked sent', error);
  }
}

/**
 * The agent is no longer in this pod, so nobody can ask it there: its asks go,
 * and the owner's Activity rows for them close. Never throws: the agent is out
 * whatever becomes of its asks, and a draft of one that stays wakes nobody.
 */
export async function endAsksOfAgent(agentUserId: string, podId: string): Promise<void> {
  try {
    const asks = await ownerAsks.listForAgentInPod(agentUserId, podId);
    if (!asks.length) return;
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    await require('./attentionItemService').resolveMany('owner_ask', asks.map((ask) => ask.id));
    await ownerAsks.deleteForAgentInPod(agentUserId, podId);
  } catch (error) {
    warn('asks of an agent that left are still here', error);
  }
}
